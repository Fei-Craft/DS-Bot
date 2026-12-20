import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { makeStatefulReact } from './stateful-react.js'

// jsdom comes from the harness that test/harness-resolve.mjs found, like the dsh packages.
const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

// The activity row and the diagnostics it reports into, bundled once and run with a
// minimal React stand-in; the row's DOM helpers only read `document` at call time.
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { findHost, releaseHost, rowVisible, pickActivity, freshInputAt, backgroundActivity, serverTurnStart, serverSteeredAt, dmHostWork, selectHostWork, hostWorkNote, isSteerNewer } from './src/client/activity-row.js'",
      "export { clientErrors } from './src/client/diagnostics.js'",
    ].join('\n'),
    resolveDir: PLUGIN,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: Symbol('Fragment'),
  useEffect() {}, useLayoutEffect() {}, useState: initial => [initial, () => {}],
  useMemo: make => make(), useRef: current => ({ current }), useId: () => 'id',
}
const dom = new JSDOM('<!doctype html><body></body>')
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  document: dom.window.document,
  window: { matchMedia: () => ({ matches: false }) },
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: fn => setTimeout(fn, 0),
  cancelAnimationFrame: id => clearTimeout(id),
  require: name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: node => node } : {}),
})
const { findHost, releaseHost, rowVisible, pickActivity, freshInputAt, backgroundActivity, serverTurnStart, serverSteeredAt, dmHostWork, selectHostWork, hostWorkNote, isSteerNewer, clientErrors } = module.exports

// The shell renders its running status inside the flow, before the pending steering
// rows, so hosting the row there puts it above an interjection's echo until the echo
// commits to the transcript — the row first sits between two user messages and then
// jumps below the new one. The row mounts at the flow (the column around the shell's
// slot), where it stays after those rows, even under an extra wrapper.
test('the activity row mounts at the flow around the running slot, not at the slot', () => {
  dom.window.document.body.innerHTML = '<div data-bt-flow id="flow"><div class="wrap"><div data-bt-running id="slot"></div></div></div>'
  const host = findHost()
  assert.equal(host?.id, 'flow')
})

test('the activity row stays after a pending steer echo, and after the message once it commits', () => {
  dom.window.document.body.innerHTML = [
    '<div data-bt-flow id="flow">',
    '<div data-bt-slot="conversation.chat.flow">',
    '<div data-bt-flow-key="u1" data-bt-flow-kind="user" id="first">first message</div>',
    '<div data-bt-running id="slot"></div>',
    '<div data-bt-flow-key="s1" data-bt-flow-kind="steering" id="echo">a steer</div>',
    '</div>',
    '</div>',
  ].join('')
  const doc = dom.window.document
  const row = doc.createElement('div')
  row.className = 'bt-typing'
  findHost().appendChild(row)
  const echo = doc.getElementById('echo')
  const first = doc.getElementById('first')
  // Document order is what the eye reads: the pending echo draws before the row.
  assert.ok(echo.compareDocumentPosition(row) & doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING, 'the pending steer draws above the row')
  assert.ok(first.compareDocumentPosition(echo) & doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING)
  // The echo commits into the transcript: the row must still come after it.
  echo.remove()
  const committed = doc.createElement('div')
  committed.id = 'committed'
  committed.setAttribute('data-bt-flow-key', 's1')
  committed.setAttribute('data-bt-flow-kind', 'steering')
  doc.getElementById('slot').before(committed)
  assert.ok(committed.compareDocumentPosition(row) & doc.defaultView.Node.DOCUMENT_POSITION_FOLLOWING, 'the committed steer still draws above the row')
})

test('without the running slot the row mounts at the flow tail', () => {
  dom.window.document.body.innerHTML = '<div data-bt-flow id="flow"><div data-bt-flow-key="1"></div></div>'
  const host = findHost()
  assert.equal(host?.id, 'flow')
})

// The search walks the whole transcript, so it runs again only when the slot it found
// leaves its flow.
test('the activity row keeps its flow while the slot stays, and follows the slot when it leaves', () => {
  const doc = dom.window.document
  doc.body.innerHTML = '<div data-bt-flow id="one"><div data-bt-running id="slot"></div></div><div data-bt-flow id="two"></div>'
  assert.equal(findHost()?.id, 'one')
  const query = doc.querySelector
  let queries = 0
  doc.querySelector = (selector) => { queries += 1; return query.call(doc, selector) }
  try {
    for (let i = 0; i < 5; i++) assert.equal(findHost()?.id, 'one')
    assert.equal(queries, 0)
    doc.getElementById('two').appendChild(doc.getElementById('slot'))
    assert.equal(findHost()?.id, 'two')
    doc.getElementById('slot').remove()
    assert.equal(findHost()?.id, 'one')
    doc.getElementById('one').insertAdjacentHTML('beforeend', '<div data-bt-running></div>')
    assert.equal(findHost()?.id, 'one')
  } finally {
    delete doc.querySelector
  }
})

test('a slot that stops running or a released row searches again', () => {
  const doc = dom.window.document
  doc.body.innerHTML = '<div data-bt-flow id="one"></div><div data-bt-flow id="two"><div data-bt-running id="slot"></div></div>'
  assert.equal(findHost()?.id, 'two')
  doc.getElementById('slot').removeAttribute('data-bt-running')
  assert.equal(findHost()?.id, 'one')
  doc.getElementById('slot').setAttribute('data-bt-running', '')
  assert.equal(findHost()?.id, 'two')
  const query = doc.querySelector
  let queries = 0
  doc.querySelector = (selector) => { queries += 1; return query.call(doc, selector) }
  try {
    releaseHost()
    assert.equal(findHost()?.id, 'two')
    assert.equal(queries, 1)
  } finally {
    delete doc.querySelector
  }
})

test('a missing chat flow is reported once per page, not on every retry', () => {
  dom.window.document.body.innerHTML = '<div></div>'
  const before = clientErrors().filter(entry => entry.text.startsWith('activity row:')).length
  assert.equal(findHost(), null)
  assert.equal(findHost(), null)
  const entries = clientErrors().filter(entry => entry.text.startsWith('activity row:'))
  assert.equal(entries.length, before + 1)
  assert.match(entries.at(-1).text, /activity row:/)
})

// The row hides while a reply streams — but a turn that streams first and runs a
// tool after keeps the row once the tool starts.
test('the row shows while a turn runs, also when text streamed before a tool', () => {
  const bot = {}
  const cases = [
    [{ running: true, streaming: false, tools: [], relaying: false, bot }, true],
    [{ running: true, streaming: true, tools: [], relaying: false, bot }, false],
    [{ running: true, streaming: true, tools: [{ label: 'x' }], relaying: false, bot }, true],
    [{ running: true, streaming: false, tools: [{ label: 'x' }], relaying: false, bot }, true],
    [{ running: false, streaming: false, tools: [{ label: 'x' }], relaying: false, bot }, false],
    [{ running: false, preparing: true, streaming: false, tools: [], relaying: false, bot }, true],
    [{ running: true, streaming: true, tools: [{ relay: true }], relaying: true, bot }, false],
    [{ running: true, streaming: false, tools: [{ relay: true }], relaying: true, bot }, false],
    [{ running: true, streaming: false, tools: [], relaying: false }, false],
    [{ running: true, streaming: false, tools: [], relaying: false, room: {} }, true],
  ]
  for (const [input, expected] of cases) assert.equal(rowVisible(input), expected, JSON.stringify(input))
})

// Only host-confirmed steeredAt (set once the Bot actually reads a mid-turn steer)
// restarts the activity row; optimistic/unread pendingSubmissions never fake a new clock.
test('freshInputAt ignores optimistic/unread submissions and uses only host-confirmed steeredAt', () => {
  const submissions = [
    { placement: 'queued', time: 300 },
    { placement: 'steering', time: 100 },
    { placement: 'direct', time: 250 },
    { placement: 'transcript', time: 200 },
  ]
  assert.equal(freshInputAt(submissions, undefined), 0)
  assert.equal(freshInputAt(submissions, 400), 400)
  assert.equal(freshInputAt(submissions, 50), 50)
  assert.equal(freshInputAt([{ placement: 'queued', time: 300 }], undefined), 0)
  assert.equal(freshInputAt(undefined, 400), 400)
  assert.equal(freshInputAt([], undefined), 0)
  assert.equal(serverSteeredAt({
    sessionId: 'b1',
    bot: { id: 'b1', sessionId: 'b1-part-2' },
    work: { steered: { 'b1-part-2': 500 } },
  }), 500)
})

test('pickActivity prefers a newer host activity over an older chat note and hides host-only work while streaming', () => {
  const olderTool = { label: 'Opening a file', state: 'searching', at: 100 }
  const newerHost = { label: 'Running shell commands', state: 'working' }
  const picked = pickActivity({ tools: [olderTool], localNote: newerHost, localAt: 200, streaming: false })
  assert.equal(picked?.source, 'local')
  assert.equal(picked?.label, 'Running shell commands')
  assert.equal(picked?.at, 200)

  // A newer chat tool still wins over an older host activity.
  const newerTool = { label: 'Writing changes', state: 'working', at: 300 }
  const toolPicked = pickActivity({ tools: [newerTool], localNote: newerHost, localAt: 200, streaming: false })
  assert.equal(toolPicked?.source, 'tool')
  assert.equal(toolPicked?.label, 'Writing changes')

  // Host status alone stays hidden while reply text is already streaming.
  assert.equal(pickActivity({ tools: [], localNote: newerHost, localAt: 200, streaming: true }), undefined)

  // Waiting on an async local-CLI subagent stays hidden while text is actively streaming
  // (e.g. during the final answer), and surfaces once streaming pauses during a silent wait.
  const waitingSubagent = { label: 'Waiting on subagent · Probe Reader', state: 'waiting', waiting: true }
  assert.equal(pickActivity({ tools: [], localNote: waitingSubagent, localAt: 250, streaming: true, streamPaused: false }), undefined)
  const pickedWait = pickActivity({ tools: [], localNote: waitingSubagent, localAt: 250, streaming: true, streamPaused: true })
  assert.equal(pickedWait?.source, 'local')
  assert.equal(pickedWait?.label, 'Waiting on subagent · Probe Reader')
  assert.equal(pickedWait?.state, 'waiting')
  assert.equal(rowVisible({ running: true, streaming: true, tools: [pickedWait], relaying: false, bot: { id: 'b1' } }), true)
  // Ordinary non-waiting host status stays hidden even if streamPaused is true.
  assert.equal(pickActivity({ tools: [], localNote: newerHost, localAt: 200, streaming: true, streamPaused: true }), undefined)

  // Once the host clears the CLI's tool action, no stale host candidate remains:
  // the row's caller falls back to its ordinary thinking phrase.
  assert.equal(pickActivity({ tools: [], localNote: null, localAt: 200, streaming: false }), undefined)
})

// The move-to-background action stays invisible and borderless at rest so the
// activity row remains quiet, reveals smoothly on hover/focus/touch-open/busy
// (except while exiting), keeps :disabled dimmed, and respects reduced motion.
test('activity-row background action stays hidden and borderless at rest, with valid cascade and reduced-motion rules', async () => {
  const { outputFiles: styleFiles } = await build({
    stdin: { contents: "export { CONVERSATION_CSS } from './src/client/styles.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const styleMod = { exports: {} }
  runInNewContext(styleFiles[0].text, {
    module: styleMod, exports: styleMod.exports,
    require: () => react,
  })
  const styleDom = new JSDOM('<!doctype html><html><head></head><body></body></html>')
  const styleEl = styleDom.window.document.createElement('style')
  styleEl.textContent = styleMod.exports.CONVERSATION_CSS
  styleDom.window.document.head.appendChild(styleEl)
  const rules = [...styleEl.sheet.cssRules]
  const rowRule = rules.find(rule => rule.selectorText === '.bt-typing')
  const bgRule = rules.find(rule => rule.selectorText === '.bt-typing-bg')
  const wrapRule = rules.find(rule => rule.selectorText === '.bt-typing-bg-wrap')
  const revealSel = '.bt-typing:is(:focus-within,[data-bg-open],[data-bg-busy]):not([data-exiting])'
  const revealWrapRule = rules.find(rule => rule.selectorText === `${revealSel}>.bt-typing-bg-wrap`)
  const revealBgRule = rules.find(rule => rule.selectorText === `${revealSel} .bt-typing-bg`)
  const revealDisabledRule = rules.find(rule => rule.selectorText === `${revealSel} .bt-typing-bg:disabled`)
  const hoverBlock = rules.find(rule => rule.conditionText?.replace(/\s+/g, '') === '(hover:hover)'
    && [...rule.cssRules].some(inner => inner.selectorText?.includes('.bt-typing:hover:not([data-exiting])')))
  const reducedBlock = rules.find(rule => rule.conditionText?.replace(/\s+/g, '') === '(prefers-reduced-motion:reduce)'
    && [...rule.cssRules].some(inner => inner.selectorText?.includes('.bt-typing-bg')))
  const offTransformRule = rules.find(rule => rule.selectorText?.includes('body[data-bt-effects=off]')
    && rule.selectorText.includes('.bt-typing-bg:hover:not(:disabled) .bt-typing-bg-ico'))
  const offScaleRule = rules.find(rule => rule.selectorText === 'body[data-bt-effects=off] .bt-typing-bg:active:not(:disabled)')
  assert.ok(rowRule && bgRule && wrapRule && revealWrapRule && revealBgRule && revealDisabledRule && hoverBlock && reducedBlock && offTransformRule && offScaleRule)
  // Unconditional reveal must not include :hover so touch sticky-hover cannot block tap dismissal.
  assert.equal(rules.some(r => r.selectorText?.includes('.bt-typing') && r.selectorText.includes(':hover') && r.selectorText.includes('.bt-typing-bg-wrap')), false)
  assert.equal(rowRule.style.getPropertyValue('box-sizing'), 'border-box')
  assert.equal(bgRule.style.getPropertyValue('border-width') || bgRule.style.getPropertyValue('border'), '0px')
  assert.equal(bgRule.style.getPropertyValue('opacity'), '0')
  assert.equal(bgRule.style.getPropertyValue('pointer-events'), 'none')
  assert.equal(wrapRule.style.getPropertyValue('grid-template-columns'), '0fr')
  assert.equal(revealWrapRule.style.getPropertyValue('grid-template-columns'), '1fr')
  assert.equal(revealBgRule.style.getPropertyValue('opacity'), '1')
  assert.equal(revealBgRule.style.getPropertyValue('pointer-events'), 'auto')
  assert.equal(Number(revealDisabledRule.style.getPropertyValue('opacity')), 0.55)
  const hoverInner = [...hoverBlock.cssRules]
  assert.ok(hoverInner.some(r => r.selectorText === '.bt-typing:hover:not([data-exiting])>.bt-typing-bg-wrap' && r.style.getPropertyValue('grid-template-columns') === '1fr'))
  assert.ok(hoverInner.some(r => r.selectorText === '.bt-typing:hover:not([data-exiting]) .bt-typing-bg' && r.style.getPropertyValue('opacity') === '1' && r.style.getPropertyValue('pointer-events') === 'auto'))
  assert.ok(hoverInner.some(r => r.selectorText === '.bt-typing:hover:not([data-exiting]) .bt-typing-bg:disabled' && Number(r.style.getPropertyValue('opacity')) === 0.55))
  const reducedInner = [...reducedBlock.cssRules]
  assert.ok(reducedInner.some(r => r.selectorText?.includes('.bt-typing-bg:hover:not(:disabled) .bt-typing-bg-ico') && r.style.getPropertyValue('transform') === 'none'))
  assert.ok(reducedInner.some(r => r.selectorText === '.bt-typing-bg:active:not(:disabled)' && r.style.getPropertyValue('scale') === 'none'))
  assert.ok(reducedInner.some(r => r.selectorText?.includes('.bt-typing-task') && r.style.getPropertyValue('transition') === 'none'))
  assert.ok(reducedInner.some(r => r.selectorText === '.bt-typing-task:active:not(:disabled)' && r.style.getPropertyValue('scale') === 'none'))
  const offTaskTransitionRule = rules.find(rule => rule.selectorText?.includes('body[data-bt-effects=off]') && rule.selectorText.includes('.bt-typing-task') && rule.style.getPropertyValue('transition') === 'none')
  const offTaskScaleRule = rules.find(rule => rule.selectorText === 'body[data-bt-effects=off] .bt-typing-task:active:not(:disabled)')
  assert.ok(offTaskTransitionRule && offTaskScaleRule)
  assert.equal(offTransformRule.style.getPropertyValue('transform'), 'none')
  assert.equal(offScaleRule.style.getPropertyValue('scale'), 'none')
  assert.equal(offTaskScaleRule.style.getPropertyValue('scale'), 'none')
})

test('ActivityIndicator omits retired background button and backgroundActivity returns null (#2808)', async () => {
  assert.equal(backgroundActivity(undefined), null)
  assert.equal(backgroundActivity({
    id: 'b1',
    tasks: [{ id: 't1', title: 'Review open PRs', status: 'running', startedAt: 5000 }],
  }), null)
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
  const deferredEffects = []
  const React = {
    ...baseReact,
    useEffect: (fn, deps) => baseReact.useEffect(() => {
      let cleanup
      deferredEffects.push(() => { cleanup = fn() })
      return () => { if (typeof cleanup === 'function') cleanup() }
    }, deps),
  }
  const render = (el) => {
    const tree = baseRender(el)
    while (deferredEffects.length > 0) deferredEffects.shift()()
    return tree
  }
  const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"><div data-bt-running></div></div></body>')
  const compMod = { exports: {} }
  runInNewContext(compFiles[0].text, {
    module: compMod, exports: compMod.exports,
    document: compDom.window.document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    Element: compDom.window.Element,
    MutationObserver: compDom.window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout, clearTimeout,
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ActivityIndicator } = compMod.exports
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const props = {
    sessionId: 's1',
    useRoster: sel => sel({ byId: { s1: { id: 'b1', name: 'Chief', tasks: [{ id: 't1', status: 'running', title: 'Old' }] } }, roomsById: {} }),
    useSessionStatus: sel => sel(new Map([['s1', { running: true }]])),
    useSession: sel => sel({ pendingSubmissions: [] }),
    useLive: sel => sel({}),
    useWork: sel => sel({ canBackground: {}, turns: { s1: 1000 } }),
    actions: { clearLive() {}, reportError() {} },
  }
  try {
    let tree = render(React.createElement(ActivityIndicator, props))
    tree = render(React.createElement(ActivityIndicator, props))
    const row = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.ok(row)
    assert.equal(findNode(row, n => n.props?.className === 'bt-typing-bg'), null, 'retired Move to background button must not render')
  } finally {
    unmount()
  }
})

// Hovering the activity row's live 3D canvas mark must not apply a CSS filter
// (which forces an offscreen Gaussian-blur RenderPass every frame), and animated
// shimmer/live-canvas surfaces stay isolated on their own layers so ticks do not
// repaint the full transcript scroll container.
test('activity-row avoids hover filter on live marks and isolates shimmer/canvas layers', async () => {
  const { outputFiles: styleFiles } = await build({
    stdin: { contents: "export { SHELL_CSS, CONVERSATION_CSS } from './src/client/styles.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const styleMod = { exports: {} }
  runInNewContext(styleFiles[0].text, {
    module: styleMod, exports: styleMod.exports,
    require: () => react,
  })
  const styleDom = new JSDOM('<!doctype html><html><head></head><body></body></html>')
  const shellEl = styleDom.window.document.createElement('style')
  shellEl.textContent = styleMod.exports.SHELL_CSS
  const convEl = styleDom.window.document.createElement('style')
  convEl.textContent = styleMod.exports.CONVERSATION_CSS
  styleDom.window.document.head.append(shellEl, convEl)

  const flattenRules = (list) => {
    const out = []
    for (const rule of list) {
      out.push(rule)
      if (rule.cssRules?.length) out.push(...flattenRules(rule.cssRules))
    }
    return out
  }
  const shellRules = [...shellEl.sheet.cssRules]
  const convRules = [...convEl.sheet.cssRules]
  const allRules = [...flattenRules(shellRules), ...flattenRules(convRules)]

  assert.equal(
    allRules.some(r => r.selectorText?.includes('.bt-typing') && r.selectorText.includes('.bt-mark') && r.selectorText.includes(':hover') && r.style?.getPropertyValue('filter')),
    false,
    'hovering .bt-typing .bt-mark must not apply a CSS filter over the live canvas',
  )
  assert.equal(
    allRules.some(r => r.selectorText?.includes('.bt-typing') && r.selectorText.includes('.bt-mark') && r.style?.getPropertyValue('transition')?.includes('filter')),
    false,
    '.bt-typing .bt-mark must not transition filter on hover',
  )

  const typingRule = convRules.find(r => r.selectorText === '.bt-typing')
  assert.ok(typingRule?.style.getPropertyValue('contain').includes('layout'))
  assert.ok(typingRule?.style.getPropertyValue('contain').includes('style'))
  assert.equal(typingRule?.style.getPropertyValue('contain').includes('paint'), false, '.bt-typing must not clip overflowing live avatar canvas')

  const shimmerRule = convRules.find(r => r.selectorText === '.bt-shimmer')
  assert.equal(shimmerRule?.style.getPropertyValue('display'), 'inline-block')
  assert.equal(shimmerRule?.style.getPropertyValue('contain'), 'paint')
  assert.equal(shimmerRule?.style.getPropertyValue('will-change'), 'transform')

  const reducedBlock = convRules.find(r => r.conditionText?.replace(/\s+/g, '') === '(prefers-reduced-motion:reduce)'
    && [...r.cssRules].some(inner => inner.selectorText === '.bt-shimmer'))
  const reducedInner = [...(reducedBlock?.cssRules ?? [])]
  assert.equal(reducedInner.find(r => r.selectorText === '.bt-shimmer')?.style.getPropertyValue('will-change'), 'auto')
  assert.equal(reducedInner.find(r => r.selectorText === '.bt-typing .bt-mark-live')?.style.getPropertyValue('will-change'), 'auto')

  const effectsOffShimmer = shellRules.find(r => r.selectorText === 'body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-shimmer')
  assert.equal(effectsOffShimmer?.style.getPropertyValue('will-change'), 'auto')
  const effectsOffLiveCanvas = shellRules.find(r => r.selectorText === 'body:is([data-bt-effects=reduced],[data-bt-effects=off]) .bt-typing .bt-mark-live')
  assert.equal(effectsOffLiveCanvas?.style.getPropertyValue('will-change'), 'auto')

  // Scope canvas layer promotion to the active typing row so idle sidebar marks do not hold GPU layers.
  const globalLiveCanvas = shellRules.find(r => r.selectorText === '.bt-mark-live')
  assert.equal(globalLiveCanvas?.style.getPropertyValue('will-change'), '')
  const typingLiveCanvas = convRules.find(r => r.selectorText === '.bt-typing .bt-mark-live')
  assert.equal(typingLiveCanvas?.style.getPropertyValue('will-change'), 'transform')

  const composerRule = convRules.find(r => r.selectorText === '[data-bt-composer]')
  assert.equal(composerRule?.style.getPropertyValue('backdrop-filter'), '')
  assert.equal(composerRule?.style.getPropertyValue('-webkit-backdrop-filter'), '')
})

test('serverTurnStart resolves server timestamps for group chats, rolled-over parts, DMs, and classic agents (#2656)', () => {
  const room = { id: 'r1', sessionId: 'r1-p2', name: 'Launch', members: ['b1', 'b2'], parts: ['r1', 'r1-p2'] }
  // Direct work.turns hit wins.
  assert.equal(serverTurnStart({
    sessionId: 'r1-p2',
    room,
    work: { turns: { 'r1-p2': 10_000 }, rooms: { r1: [{ botId: 'b1', since: 12_000 }] } },
  }), 10_000)

  // Group chat with no room-session turn in work.turns anchors to earliest non-task active member.
  assert.equal(serverTurnStart({
    sessionId: 'r1',
    room,
    work: {
      turns: {},
      rooms: {
        r1: [
          { botId: 'b0', since: 5_000, tool: 'task' },
          { botId: 'b1', since: 15_000 },
          { botId: 'b2', since: 12_000 },
          { botId: 'b3', since: 9_000, switching: true },
        ],
      },
    },
  }), 12_000)

  // Rolled-over group where sessionId is room.id falls back to work.turns[currentPart(room)].
  assert.equal(serverTurnStart({
    sessionId: 'r1',
    room,
    work: { turns: { 'r1-p2': 11_000 }, rooms: {} },
  }), 11_000)

  // DM Bot with subagent-only work (no live turn in work.turns) anchors to work.bots[bot.id].since.
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: { id: 'b1', name: 'Chief' },
    work: { turns: {}, bots: { b1: { since: 18_000, tool: 'subagent' } } },
  }), 18_000)

  // Bot work belonging to a group does NOT leak into the Bot's 1:1 DM timer.
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: { id: 'b1', name: 'Chief' },
    work: { turns: {}, bots: { b1: { since: 18_000, roomId: 'r1' } } },
  }), undefined)

  // Classic agent falls back to work.agents[agentId].since.
  assert.equal(serverTurnStart({
    sessionId: 's-classic',
    agentId: 'ag1',
    work: { turns: {}, agents: { ag1: { since: 21_000 } } },
  }), 21_000)
})

test('ActivityIndicator keeps server-anchored elapsed timer when leaving and re-entering a running group chat (#2656)', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const makeEnv = () => {
    const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
    const deferredEffects = []
    const React = {
      ...baseReact,
      useEffect: (fn, deps) => baseReact.useEffect(() => {
        let cleanup
        deferredEffects.push(() => { cleanup = fn() })
        return () => { if (typeof cleanup === 'function') cleanup() }
      }, deps),
    }
    const render = (el) => {
      const tree = baseRender(el)
      while (deferredEffects.length > 0) deferredEffects.shift()()
      return tree
    }
    const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"></div></body>')
    const compMod = { exports: {} }
    runInNewContext(compFiles[0].text, {
      module: compMod, exports: compMod.exports,
      document: compDom.window.document,
      window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
      Element: compDom.window.Element,
      MutationObserver: compDom.window.MutationObserver,
      requestAnimationFrame: fn => setTimeout(fn, 0),
      cancelAnimationFrame: id => clearTimeout(id),
      setTimeout: () => 1, clearTimeout: () => {},
      require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
    })
    return { React, render, unmount, ActivityIndicator: compMod.exports.ActivityIndicator }
  }

  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }

  const serverStartedAt = Date.now() - 14_000
  const makeProps = () => ({
    sessionId: 'r1',
    away: false,
    useRoster: sel => sel({
      byId: { b1: { id: 'b1', name: 'Alpha' } },
      roomsById: { r1: { id: 'r1', name: 'Launch', members: ['b1'] } },
    }),
    useSessionStatus: sel => sel(new Map([['r1', { running: true }]])),
    useSession: sel => sel({ pendingSubmissions: [] }),
    useLive: sel => sel({}),
    useWork: sel => sel({
      turns: {},
      rooms: { r1: [{ botId: 'b1', since: serverStartedAt }] },
      bots: { b1: { since: serverStartedAt, roomId: 'r1' } },
      approvals: [],
    }),
    actions: { clearLive() {}, reportError() {} },
  })

  // First visit to the group chat.
  const firstVisit = makeEnv()
  try {
    let tree = firstVisit.render(firstVisit.React.createElement(firstVisit.ActivityIndicator, makeProps()))
    tree = firstVisit.render(firstVisit.React.createElement(firstVisit.ActivityIndicator, makeProps()))
    const elapsed = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.ok(elapsed, 'group chat activity row renders elapsed clock')
    assert.match(elapsed.children.join(''), /^· (14|15)s$/, 'first visit displays real server elapsed seconds')
  } finally {
    firstVisit.unmount()
  }

  // Re-entering the group chat remounts ActivityIndicator: timer must continue from serverStartedAt, not reset to 1s.
  const secondVisit = makeEnv()
  try {
    let tree = secondVisit.render(secondVisit.React.createElement(secondVisit.ActivityIndicator, makeProps()))
    tree = secondVisit.render(secondVisit.React.createElement(secondVisit.ActivityIndicator, makeProps()))
    const elapsed = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.ok(elapsed, 're-entered group chat activity row renders elapsed clock')
    assert.match(elapsed.children.join(''), /^· (14|15)s$/, 're-entering group chat continues from server start timestamp instead of resetting to 1s')
  } finally {
    secondVisit.unmount()
  }
})

test('ActivityIndicator keeps the real turn clock and tool label while a steer or queued send is unread, and clears steeredAt across turns', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
  const deferredEffects = []
  const React = {
    ...baseReact,
    useEffect: (fn, deps) => baseReact.useEffect(() => {
      let cleanup
      deferredEffects.push(() => { cleanup = fn() })
      return () => { if (typeof cleanup === 'function') cleanup() }
    }, deps),
  }
  const render = (el) => {
    const tree = baseRender(el)
    while (deferredEffects.length > 0) deferredEffects.shift()()
    return tree
  }
  const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"><div data-bt-running></div></div></body>')
  const compMod = { exports: {} }
  runInNewContext(compFiles[0].text, {
    module: compMod, exports: compMod.exports,
    document: compDom.window.document,
    window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
    Element: compDom.window.Element,
    MutationObserver: compDom.window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout: () => 1, clearTimeout: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ActivityIndicator } = compMod.exports
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(textOf).join('')
  }

  const now = Date.now()
  const turn1Start = now - 45_000
  const unreadSendAt = now - 3_000
  const committedSteerAt = now - 5_000
  const turn2Start = now - 20_000

  let state = {
    running: true,
    pendingSubmissions: [
      { placement: 'steering', time: unreadSendAt },
      { placement: 'direct', time: unreadSendAt },
      { placement: 'queued', time: unreadSendAt },
    ],
    live: { b1: { tool1: { label: 'Running shell commands', state: 'working', at: turn1Start + 1000 } } },
    work: { turns: { b1: turn1Start }, steered: {}, bots: { b1: { since: turn1Start } } },
  }
  const makeProps = () => ({
    sessionId: 'b1',
    away: false,
    useRoster: sel => sel({ byId: { b1: { id: 'b1', name: 'Chief' } }, roomsById: {} }),
    useSessionStatus: sel => sel(new Map([['b1', { running: state.running }]])),
    useSession: sel => sel({ pendingSubmissions: state.pendingSubmissions }),
    useLive: sel => sel(state.live),
    useWork: sel => sel(state.work),
    actions: { clearLive() {}, reportError() {} },
  })

  try {
    // 1. Unread steer/direct/queued submissions while turn 1 is still running must keep turn 1's real 45s clock and tool label.
    let tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const elapsed1 = findNode(tree, n => n.props?.className === 'bt-typing-time')
    const label1 = findNode(tree, n => n.props?.className === 'bt-typing-label')
    assert.match(textOf(elapsed1), /^· (45|46)s$/, 'unread steer must not reset turn 1 elapsed clock')
    assert.match(textOf(label1), /Running shell commands/, 'unread steer must not hide active tool label')

    // 2. Once host commits/reads the mid-turn steer (work.steered), clock advances to the host read time.
    state = { ...state, work: { turns: { b1: turn1Start }, steered: { b1: committedSteerAt }, bots: { b1: { since: turn1Start } } } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const elapsed2 = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.match(textOf(elapsed2), /^· (5|6)s$/, 'host-confirmed mid-turn steer updates elapsed clock')

    // 3. After turn 1 ends and turn 2 runs with an older timestamp than turn 1's steer (no stale inputRef leak).
    state = { ...state, running: false, work: { turns: {}, steered: {}, bots: {} } }
    render(React.createElement(ActivityIndicator, makeProps()))
    state = {
      running: true,
      pendingSubmissions: [],
      live: {},
      work: { turns: { b1: turn2Start }, steered: {}, bots: { b1: { since: turn2Start } } },
    }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const elapsed3 = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.match(textOf(elapsed3), /^· (20|21)s$/, 'next turn uses its own server start without leaking previous steeredAt')
  } finally {
    unmount()
  }
})

test('ActivityIndicator displays real host workPhrase across all DM tools, isolates concurrent group/part work, and honors mid-turn steer (#1274)', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const renderLabel = (over = {}) => {
    const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
    const deferredEffects = []
    const React = {
      ...baseReact,
      useEffect: (fn, deps) => baseReact.useEffect(() => {
        let cleanup
        deferredEffects.push(() => { cleanup = fn() })
        return () => { if (typeof cleanup === 'function') cleanup() }
      }, deps),
    }
    const render = (el) => {
      const tree = baseRender(el)
      while (deferredEffects.length > 0) deferredEffects.shift()()
      return tree
    }
    const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"><div data-bt-running></div></div></body>')
    const compMod = { exports: {} }
    runInNewContext(compFiles[0].text, {
      module: compMod, exports: compMod.exports,
      document: compDom.window.document,
      window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
      Element: compDom.window.Element,
      MutationObserver: compDom.window.MutationObserver,
      requestAnimationFrame: fn => setTimeout(fn, 0),
      cancelAnimationFrame: id => clearTimeout(id),
      setTimeout: () => 1, clearTimeout: () => {},
      require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
    })
    const { ActivityIndicator } = compMod.exports
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null
      if (pred(node)) return node
      for (const child of node.children ?? []) {
        const hit = findNode(child, pred)
        if (hit) return hit
      }
      return null
    }
    const textOf = (node) => {
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (!node || typeof node !== 'object') return ''
      return (node.children ?? []).map(textOf).join('')
    }
    const writer = { id: 'writer', sessionId: 'private-part', name: 'Writer', parts: ['old-part'] }
    const baseProps = {
      sessionId: 'private-part',
      away: false,
      useRoster: sel => sel({
        byId: { 'private-part': writer, 'old-part': writer, writer },
        roomsById: { room: { id: 'room', name: 'Ops', members: ['writer'] } },
      }),
      useSessionStatus: sel => sel(new Map([['private-part', { running: true }], ['old-part', { running: true }]])),
      useSession: sel => sel({ pendingSubmissions: [] }),
      useLive: sel => sel({}),
      useWork: sel => sel({}),
      actions: { clearLive() {}, reportError() {} },
    }
    try {
      let tree = render(React.createElement(ActivityIndicator, { ...baseProps, ...over }))
      tree = render(React.createElement(ActivityIndicator, { ...baseProps, ...over }))
      const label = findNode(tree, n => n.props?.className === 'bt-typing-label')
      return label ? textOf(label) : ''
    } finally {
      unmount()
    }
  }

  const workOf = (sessions, extra = {}) => sel => sel({
    sessions,
    bots: extra.bots ?? {},
    rooms: extra.rooms ?? { room: [{ botId: 'writer', since: 100, tool: 'write_file', note: 'Write the group minutes', toolSince: 105 }] },
    turns: extra.turns ?? { 'private-part': 100 },
    steered: extra.steered ?? {},
  })

  // 1. All DM tool types surface real workPhrase when local useLive has no labeled tool.
  assert.match(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Run unit tests', toolSince: 120 } }) }), /Run unit tests/)
  assert.match(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'edit_file', target: 'turns.js', toolSince: 120 } }) }), /Writing changes · turns\.js/)
  assert.match(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'web_search', target: 'DS Bot #1274', toolSince: 120 } }) }), /Searching online · DS Bot #1274/)
  assert.match(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'read', target: 'dump.py', toolSince: 120 } }) }), /Opening a file · dump\.py/)
  assert.match(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'read_file', said: 'Checking the schema', toolSince: 120 } }) }), /Checking the schema/)
  assert.match(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'subagent', note: 'Inspect auth middleware' } }, { turns: {} }) }), /Inspect auth middleware/)

  // 2. Unlabeled local useLive entry (e.g. MCP/custom ToolCell with label: null) falls back to host workPhrase;
  // a concrete local label still takes precedence.
  const mcpWork = workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'mcp__github__get_issue', note: 'Fetch issue #1274', toolSince: 120 } })
  assert.match(renderLabel({
    useWork: mcpWork,
    useLive: sel => sel({ 'private-part': { 'tool:c1': { label: null, state: 'working', at: Date.now() + 60_000 } } }),
  }), /Fetch issue #1274/)
  assert.match(renderLabel({
    useWork: mcpWork,
    useLive: sel => sel({ 'private-part': { 'tool:c1': { label: 'Local tool label', state: 'working', at: 101 } } }),
  }), /Local tool label/)

  // 3. Concurrent group work and archived DM parts never leak into the active DM session.
  assert.doesNotMatch(renderLabel({
    useWork: workOf({}, { bots: { writer: { roomId: 'room', since: 100, tool: 'write_file', note: 'Write the group minutes', toolSince: 105 } } }),
  }), /Write the group minutes/)
  assert.doesNotMatch(renderLabel({
    useWork: workOf({ 'old-part': { botId: 'writer', since: 50, tool: 'read_file', note: 'Old part work', toolSince: 60 } }),
  }), /Old part work/)
  assert.doesNotMatch(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 50, tool: 'bash', note: 'Stale turn tool', toolSince: 60 } }, { turns: { 'private-part': 100 } }),
  }), /Stale turn tool/)

  // 4. Legacy snapshot without work.sessions falls back to work.bots only when unambiguous and matching session/since.
  const legacyWork = (botEntry, turns = { 'private-part': 100 }) => sel => sel({ bots: { writer: botEntry }, turns, steered: {} })
  assert.match(renderLabel({ useWork: legacyWork({ since: 100, tool: 'bash', note: 'Legacy DM bash', toolSince: 110 }) }), /Legacy DM bash/)
  assert.doesNotMatch(renderLabel({ useWork: legacyWork({ roomId: 'room', since: 100, tool: 'write_file', note: 'Write the group minutes' }) }), /Write the group minutes/)
  assert.doesNotMatch(renderLabel({ useWork: legacyWork({ since: 50, tool: 'bash', note: 'Wrong since' }) }), /Wrong since/)
  assert.doesNotMatch(renderLabel({ sessionId: 'old-part', useWork: legacyWork({ since: 100, tool: 'bash', note: 'Current part only' }) }), /Current part only/)
  assert.doesNotMatch(renderLabel({ useWork: legacyWork({ since: 100, tool: 'bash', note: 'Ambiguous parts' }, { 'private-part': 100, 'old-part': 100 }) }), /Ambiguous parts/)

  // 5. Silent/UI tools do not surface generic tool phrases, and streaming final text hides host-only tool activity.
  assert.doesNotMatch(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'ask_user', note: 'Ask question', toolSince: 120 } }) }), /Ask question/)
  assert.doesNotMatch(renderLabel({ useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'task', note: 'Old task', toolSince: 120 } }) }), /Old task/)
  assert.equal(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Run unit tests', toolSince: 120 } }),
    useLive: sel => sel({ 'private-part': { reply: { text: true, at: 130 } } }),
  }), '')

  // 6. Mid-turn steer (work.steered) takes precedence over older/unconfirmed host tools, while a post-steer host tool or local tool wins.
  assert.doesNotMatch(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Pre-steer command', toolSince: 200 } }, { steered: { 'private-part': 500 } }),
  }), /Pre-steer command/)
  assert.match(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Post-steer build', toolSince: 600 } }, { steered: { 'private-part': 500 } }),
  }), /Post-steer build/)
  assert.doesNotMatch(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Untimed host tool' } }, { steered: { 'private-part': 500 } }),
  }), /Untimed host tool/)
  assert.match(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Pre-steer command', toolSince: 200 } }, { steered: { 'private-part': 500 } }),
    useLive: sel => sel({ 'private-part': { 'tool:c2': { label: 'Post-steer local tool', state: 'working', at: 600 } } }),
  }), /Post-steer local tool/)

  // 6b. Pre-steer or slow-clock ToolCell (at < inputAt) must not mask a host-clock-verified post-steer host tool.
  assert.match(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Post-steer build', toolSince: 600 } }, { steered: { 'private-part': 500 } }),
    useLive: sel => sel({ 'private-part': { 'tool:old': { label: 'Pre-steer stale cell', state: 'working', at: 200 } } }),
  }), /Post-steer build/)
  assert.match(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Post-steer build', toolSince: 600 } }, { steered: { 'private-part': 500 } }),
    useLive: sel => sel({ 'private-part': { 'tool:skew': { label: 'Slow-clock cell', state: 'working', at: 400 } } }),
  }), /Post-steer build/)
  // Active group relay cell still suppresses the row even when its client timestamp predates inputAt.
  assert.equal(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'bash', note: 'Post-steer build', toolSince: 600 } }, { steered: { 'private-part': 500 } }),
    useLive: sel => sel({ 'private-part': { 'tool:relay': { label: null, relay: true, at: 200 } } }),
  }), '')

  // 7. Local CLI waiting status continues to use localActivityNote and preserve waiting state.
  assert.match(renderLabel({
    useWork: workOf({ 'private-part': { botId: 'writer', since: 100, tool: 'cli', note: 'Waiting on subagent · Probe Reader', waiting: true, toolSince: 120 } }),
  }), /Waiting on subagent · Probe Reader/)

  // 8. Mid-turn folder switch (work.turns[sid] !== switching entry.since) still shows "Switching working folder".
  assert.match(renderLabel({
    useWork: workOf(
      { 'private-part': { botId: 'writer', since: 2_000, switching: true, folder: true } },
      { turns: { 'private-part': 1_000 } },
    ),
  }), /Switching working folder/)
})

test('dmHostWork, hostWorkNote, isSteerNewer, pickActivity, and serverTurnStart enforce session scoping and steer ordering (#1274)', () => {
  const bot = { id: 'b1', sessionId: 'b1-p2', parts: ['b1-p1'] }
  assert.equal(dmHostWork({
    sessionId: 'b1-p2',
    bot,
    work: { sessions: { 'b1-p2': { botId: 'b1', since: 100, tool: 'bash', toolSince: 120 } }, turns: { 'b1-p2': 100 } },
  })?.tool, 'bash')
  assert.equal(dmHostWork({
    sessionId: 'b1-p2',
    bot,
    work: { sessions: { 'b1-p2': { botId: 'b2', since: 100, tool: 'bash' } }, turns: { 'b1-p2': 100 } },
  }), undefined, 'mismatched botId on work.sessions entry is rejected')
  assert.equal(dmHostWork({
    sessionId: 'b1-p2',
    bot,
    work: { sessions: {}, bots: { b1: { since: 100, tool: 'bash' } }, turns: { 'b1-p2': 100 } },
  }), undefined, 'presence of work.sessions prevents falling back to Bot-wide work.bots')

  // hostWorkNote keeps local CLI waiting/masking intact while mapping DSH tools via workPhrase.
  const waitingNote = hostWorkNote({ tool: 'cli', note: 'Waiting on subagent · Analyst', waiting: true })
  assert.equal(waitingNote?.waiting, true)
  assert.equal(waitingNote?.state, 'waiting')
  assert.equal(waitingNote?.fallbackOnly, undefined)
  assert.equal(hostWorkNote({ tool: 'cli', note: 'search_tool(query: secret)' })?.label, null)
  const bashNote = hostWorkNote({ tool: 'bash', note: 'Run suite' })
  assert.equal(bashNote?.label, 'Run suite')
  assert.equal(bashNote?.state, 'working')
  assert.equal(bashNote?.fallbackOnly, true)
  assert.equal(hostWorkNote({ tool: 'show_view', note: 'Dashboard' }), null)

  // pickActivity lets fallbackOnly host work fill unlabeled local tools without overriding labeled local tools,
  // while ordinary CLI host work (fallbackOnly !== true) still competes by timestamp against unlabeled agent notes.
  assert.equal(pickActivity({
    tools: [{ label: null, state: 'working', at: 500 }],
    localNote: bashNote,
    localAt: 100,
    streaming: false,
  })?.label, 'Run suite')
  assert.equal(pickActivity({
    tools: [{ label: 'Delegating to Writer', state: 'sending', at: 100 }],
    localNote: bashNote,
    localAt: 500,
    streaming: false,
  })?.label, 'Delegating to Writer')
  const olderCliNote = hostWorkNote({ tool: 'cli', note: 'bash build' })
  assert.equal(olderCliNote?.label, 'Running shell commands')
  assert.equal(olderCliNote?.fallbackOnly, undefined)
  const newerUnlabeledAgent = pickActivity({
    tools: [{ label: null, state: 'working', at: 200 }],
    localNote: olderCliNote,
    localAt: 100,
    streaming: false,
  })
  assert.equal(newerUnlabeledAgent?.source, 'tool', 'newer unlabeled agent:* activity beats older labeled CLI host note')
  assert.equal(newerUnlabeledAgent?.label, null)
  const newerCliWins = pickActivity({
    tools: [{ label: null, state: 'working', at: 100 }],
    localNote: olderCliNote,
    localAt: 200,
    streaming: false,
  })
  assert.equal(newerCliWins?.source, 'local', 'newer CLI host note still beats older unlabeled agent:* activity')
  assert.equal(newerCliWins?.label, 'Running shell commands')

  // isSteerNewer compares host clock against host clock for host-sourced notes AND transcript notes with hostAt,
  // and honors live-observed preSteer/postSteer tags without comparing browser vs host epochs.
  assert.equal(isSteerNewer(0, { source: 'local', hostToolSince: 100 }), false)
  assert.equal(isSteerNewer(500, { source: 'local', hostToolSince: 200 }), true)
  assert.equal(isSteerNewer(500, { source: 'local', hostToolSince: 500 }), false)
  assert.equal(isSteerNewer(500, { source: 'local', hostToolSince: 600 }), false)
  assert.equal(isSteerNewer(500, { source: 'local', hostSince: 500 }), true)
  assert.equal(isSteerNewer(500, { source: 'local', hostSince: 600 }), false)
  assert.equal(isSteerNewer(500, { source: 'tool', hostAt: 200, at: 99_999 }), true, 'pre-steer hostAt loses to steer even when browser clock is far ahead')
  assert.equal(isSteerNewer(500, { source: 'tool', hostAt: 600, at: 10 }), false, 'post-steer hostAt wins over steer even when browser clock is behind')
  assert.equal(isSteerNewer(500, { source: 'tool', preSteer: true, at: 99_999 }), true, 'live-observed preSteer tag suppresses stale note regardless of client clock')
  assert.equal(isSteerNewer(500, { source: 'tool', postSteer: true, at: 10 }), false, 'live-observed postSteer tag admits fresh note regardless of client clock')

  // serverTurnStart reads work.sessions before Bot-wide work.bots when available.
  assert.equal(serverTurnStart({
    sessionId: 'b1-p2',
    bot,
    work: {
      turns: {},
      sessions: { 'b1-p2': { botId: 'b1', since: 42_000, tool: 'subagent' } },
      bots: { b1: { since: 11_000, roomId: 'r1' } },
    },
  }), 42_000)

  // dmHostWork exempts mid-turn switching entries from `since !== start` in both work.sessions and legacy work.bots.
  assert.deepEqual(dmHostWork({
    sessionId: 'b1-p2',
    bot,
    work: {
      turns: { 'b1-p2': 1_000 },
      sessions: { 'b1-p2': { botId: 'b1', since: 2_000, switching: true, folder: true } },
    },
  }), { botId: 'b1', since: 2_000, switching: true, folder: true })
  assert.deepEqual(dmHostWork({
    sessionId: 'b1-p2',
    bot,
    work: {
      turns: { 'b1-p2': 1_000 },
      bots: { b1: { since: 2_000, switching: true, folder: true } },
    },
  }), { since: 2_000, switching: true, folder: true })

  // Rotated Bot (viewing part 2+) must NOT fall back to archived part 1's `bot.id` key in serverTurnStart / serverSteeredAt;
  // viewing archived part 1 (`sessionId === bot.id` when `bot.parts` includes `bot.id`) MUST keep its own direct entries
  // and NEVER inherit current part 2's work/turns/steered/moveAt; a logical `bot.id` (not in `parts` and no direct work)
  // still resolves `currentPart(bot)`.
  const rotated = { id: 'b1', sessionId: 'b1-p2', parts: ['b1', 'b1-p1'] }
  const logicalBot = { id: 'b1', sessionId: 'b1-p2', parts: ['b1-p1'] }
  assert.equal(serverTurnStart({
    sessionId: 'b1-p2',
    bot: rotated,
    work: { turns: { b1: 1_000 }, sessions: { b1: { botId: 'b1', since: 1_000, tool: 'bash' } } },
  }), undefined, 'rotated part 2 must not inherit archived part 1 work.turns[bot.id] or work.sessions[bot.id]')
  assert.equal(serverSteeredAt({
    sessionId: 'b1-p2',
    bot: rotated,
    work: { steered: { b1: 1_500 } },
  }), undefined, 'rotated part 2 must not inherit archived part 1 work.steered[bot.id]')
  assert.equal(serverTurnStart({
    sessionId: 'b1-p1',
    bot: rotated,
    work: { turns: { 'b1-p2': 2_000, b1: 1_000 }, sessions: { 'b1-p2': { botId: 'b1', since: 2_000 } } },
  }), undefined, 'archived part must not inherit current part or bot.id timestamps')
  assert.equal(serverSteeredAt({
    sessionId: 'b1-p1',
    bot: rotated,
    work: { steered: { 'b1-p2': 2_500, b1: 1_500 } },
  }), undefined, 'archived part must not inherit current part or bot.id steeredAt')

  // Archived Part 1 (`b1` in `bot.parts`): preserves its own direct entries and never inherits Part 2!
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: rotated,
    work: {
      turns: { b1: 1_000, 'b1-p2': 2_000 },
      sessions: { b1: { botId: 'b1', since: 1_000, tool: 'read_file' }, 'b1-p2': { botId: 'b1', since: 2_000, tool: 'bash' } },
    },
  }), 1_000, 'archived Part 1 (bot.id in parts) keeps its own direct work.turns[b1]')
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: rotated,
    work: { turns: { 'b1-p2': 2_000 }, sessions: { 'b1-p2': { botId: 'b1', since: 2_000, tool: 'bash' } } },
  }), undefined, 'idle archived Part 1 (bot.id in parts) must not inherit Part 2 turn start')
  assert.equal(serverSteeredAt({
    sessionId: 'b1',
    bot: rotated,
    work: { steered: { b1: 1_500, 'b1-p2': 2_500 } },
  }), 1_500, 'archived Part 1 keeps its own direct work.steered[b1]')
  assert.equal(serverSteeredAt({
    sessionId: 'b1',
    bot: rotated,
    work: { steered: { 'b1-p2': 2_500 } },
  }), undefined, 'idle archived Part 1 must not inherit Part 2 steeredAt')
  assert.deepEqual(dmHostWork({
    sessionId: 'b1',
    bot: rotated,
    work: {
      turns: { b1: 1_000, 'b1-p2': 2_000 },
      sessions: {
        b1: { botId: 'b1', since: 1_000, tool: 'read_file', note: 'Old part' },
        'b1-p2': { botId: 'b1', since: 2_000, tool: 'bash', note: 'Current part' },
      },
    },
  }), { botId: 'b1', since: 1_000, tool: 'read_file', note: 'Old part' }, 'archived Part 1 reads its own work.sessions[b1]')
  assert.equal(dmHostWork({
    sessionId: 'b1',
    bot: rotated,
    work: {
      turns: { 'b1-p2': 2_000 },
      sessions: { 'b1-p2': { botId: 'b1', since: 2_000, switching: true, folder: true } },
    },
  }), undefined, 'idle archived Part 1 must not inherit Part 2 folder switch')

  // Logical bot.id alias (`bot.id` NOT in `bot.parts` and no direct `work` entries): resolves `currentPart(bot)`.
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: logicalBot,
    work: { turns: { 'b1-p2': 2_000 }, sessions: {} },
  }), 2_000, 'logical bot.id resolves currentPart(bot) turn start')
  assert.equal(serverTurnStart({
    sessionId: 'b1',
    bot: logicalBot,
    work: { turns: {}, sessions: { 'b1-p2': { botId: 'b1', since: 2_000 } } },
  }), 2_000, 'logical bot.id resolves currentPart(bot) work.sessions entry')
  assert.equal(serverSteeredAt({
    sessionId: 'b1',
    bot: logicalBot,
    work: { steered: { 'b1-p2': 2_500 } },
  }), 2_500, 'logical bot.id resolves currentPart(bot) steeredAt')
  assert.deepEqual(dmHostWork({
    sessionId: 'b1',
    bot: logicalBot,
    work: {
      turns: { 'b1-p2': 2_000 },
      sessions: { 'b1-p2': { botId: 'b1', since: 2_000, tool: 'bash', note: 'Current part' } },
    },
  }), { botId: 'b1', since: 2_000, tool: 'bash', note: 'Current part' }, 'dmHostWork resolves logical bot.id to currentPart(bot) work.sessions entry')
  assert.equal(dmHostWork({
    sessionId: 'b1-p1',
    bot: rotated,
    work: {
      turns: { 'b1-p2': 2_000 },
      sessions: { 'b1-p2': { botId: 'b1', since: 2_000, tool: 'bash' } },
    },
  }), undefined, 'archived non-botId part still reads only its exact work.sessions key')

  // selectHostWork reuses the prior object reference when fields match (no JSON.stringify churn)
  // and allocates a fresh object when any projected field changes.
  const first = selectHostWork(null, {
    botId: 'b1',
    tool: 'bash',
    said: 'Running checks',
    note: 'Run unit tests',
    target: 'turns.js',
    waiting: false,
    since: 1_000,
    toolSince: 1_200,
    extraIgnored: 'tick-1',
  })
  assert.deepEqual({ ...first }, {
    tool: 'bash',
    said: 'Running checks',
    note: 'Run unit tests',
    target: 'turns.js',
    waiting: false,
    since: 1_000,
    toolSince: 1_200,
  })
  const sameTick = selectHostWork(first, {
    botId: 'b1',
    tool: 'bash',
    said: 'Running checks',
    note: 'Run unit tests',
    target: 'turns.js',
    waiting: false,
    since: 1_000,
    toolSince: 1_200,
    extraIgnored: 'tick-2',
  })
  assert.strictEqual(sameTick, first, 'identical projected host work fields must reuse the previous reference')
  const changedToolSince = selectHostWork(first, { ...first, toolSince: 1_300 })
  assert.notStrictEqual(changedToolSince, first)
  assert.equal(changedToolSince.toolSince, 1_300)
  assert.equal(selectHostWork(first, { ...first, switching: true }), null)
  assert.equal(selectHostWork(first, { ...first, tool: 'ask_user' }), null)
  assert.equal(selectHostWork(first, { ...first, roomId: 'r1' }), null)
  assert.equal(selectHostWork(first, undefined), null)
})

test('ActivityIndicator anchors mid-turn folder switch elapsed time to moveAt and resurfaces waiting local CLI after 3s stream pause (#1274)', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: { contents: "export { ActivityIndicator } from './src/client/activity-row.js'", resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const makeTimerEnv = () => {
    const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
    const deferredEffects = []
    const React = {
      ...baseReact,
      useEffect: (fn, deps) => baseReact.useEffect(() => {
        let cleanup
        deferredEffects.push(() => { cleanup = fn() })
        return () => { if (typeof cleanup === 'function') cleanup() }
      }, deps),
    }
    const render = (el) => {
      const tree = baseRender(el)
      while (deferredEffects.length > 0) deferredEffects.shift()()
      return tree
    }
    let now = 10_000
    let nextId = 1
    const timers = new Map()
    const fakeSetTimeout = (fn, ms = 0) => {
      const id = nextId++
      timers.set(id, { fn, due: now + Math.max(0, ms) })
      return id
    }
    const fakeClearTimeout = (id) => { timers.delete(id) }
    const advance = (ms) => {
      const target = now + ms
      while (true) {
        let earliestId = null
        let earliest = null
        for (const [id, item] of timers) {
          if (item.due <= target && (earliest === null || item.due < earliest.due)) {
            earliestId = id
            earliest = item
          }
        }
        if (earliest === null) break
        timers.delete(earliestId)
        now = earliest.due
        earliest.fn()
      }
      now = target
    }
    const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"><div data-bt-running></div></div></body>')
    const compMod = { exports: {} }
    runInNewContext(compFiles[0].text, {
      module: compMod, exports: compMod.exports,
      document: compDom.window.document,
      window: { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} },
      Element: compDom.window.Element,
      MutationObserver: compDom.window.MutationObserver,
      requestAnimationFrame: fn => fakeSetTimeout(fn, 0),
      cancelAnimationFrame: fakeClearTimeout,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      Date: Object.assign(function FakeDate(...args) { return args.length ? new Date(...args) : new Date(now) }, { now: () => now }),
      require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
    })
    return { React, render, unmount, advance, ActivityIndicator: compMod.exports.ActivityIndicator }
  }
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(textOf).join('')
  }

  // Part A: Mid-turn folder switch uses moveAt (2_000) for elapsed clock instead of turn start (1_000).
  const envMove = makeTimerEnv()
  try {
    const writer = { id: 'writer', sessionId: 'private-part', name: 'Writer', parts: [] }
    const moveProps = {
      sessionId: 'private-part',
      away: false,
      useRoster: sel => sel({ byId: { 'private-part': writer, writer }, roomsById: {} }),
      useSessionStatus: sel => sel(new Map([['private-part', { running: true }]])),
      useLive: sel => sel({}),
      useWork: sel => sel({
        turns: { 'private-part': 1_000 },
        sessions: { 'private-part': { botId: 'writer', since: 2_000, switching: true, folder: true } },
        steered: {},
      }),
      actions: { clearLive() {}, reportError() {} },
    }
    let tree = envMove.render(envMove.React.createElement(envMove.ActivityIndicator, moveProps))
    tree = envMove.render(envMove.React.createElement(envMove.ActivityIndicator, moveProps))
    assert.match(textOf(findNode(tree, n => n.props?.className === 'bt-typing-label')), /Switching working folder/)
    const elapsed = findNode(tree, n => n.props?.className === 'bt-typing-time')
    assert.ok(elapsed, 'mid-turn folder switch renders elapsed clock')
    // now === 10_000, moveAt === 2_000 -> 8s (whereas turn start 1_000 would be 9s)
    assert.equal(textOf(elapsed), '· 8s', 'mid-turn folder switch elapsed clock anchors to moveAt (2000), not turn start (1000)')
  } finally {
    envMove.unmount()
  }

  // Part B: 3s STREAM_PAUSE_MS reappearance path while waiting on an async local-CLI subagent.
  const envPause = makeTimerEnv()
  try {
    const writer = { id: 'writer', sessionId: 'private-part', name: 'Writer', parts: [] }
    let liveState = { 'private-part': { reply: { text: true, at: 9_000, len: 20 } } }
    const makeProps = () => ({
      sessionId: 'private-part',
      away: false,
      useRoster: sel => sel({ byId: { 'private-part': writer, writer }, roomsById: {} }),
      useSessionStatus: sel => sel(new Map([['private-part', { running: true }]])),
      useLive: sel => sel(liveState),
      useWork: sel => sel({
        turns: { 'private-part': 8_000 },
        sessions: { 'private-part': { botId: 'writer', since: 8_000, tool: 'cli', note: 'Waiting on subagent · Probe Reader', waiting: true, toolSince: 8_500 } },
        steered: {},
      }),
      actions: { clearLive() {}, reportError() {} },
    })

    // Initially streaming actively: waiting row stays hidden before 3s pause.
    let tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    assert.equal(findNode(tree, n => n.props?.className === 'bt-typing-label'), null, 'waiting row stays hidden while reply text actively streams')

    // Advancing 2s and growing text length resets the 3s silence timer.
    envPause.advance(2_000)
    liveState = { 'private-part': { reply: { text: true, at: 9_000, len: 48 } } }
    tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    envPause.advance(2_000)
    tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    assert.equal(findNode(tree, n => n.props?.className === 'bt-typing-label'), null, 'text progress resets the 3s STREAM_PAUSE_MS timer')

    // Remaining 1s of silence reaches 3_000ms -> waiting row resurfaces.
    envPause.advance(1_000)
    tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    assert.match(textOf(findNode(tree, n => n.props?.className === 'bt-typing-label')), /Waiting on subagent · Probe Reader/, 'waiting row resurfaces after 3s stream pause')

    // Resuming text streaming hides the waiting row again immediately.
    liveState = { 'private-part': { reply: { text: true, at: 9_000, len: 80 } } }
    tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    envPause.advance(200)
    tree = envPause.render(envPause.React.createElement(envPause.ActivityIndicator, makeProps()))
    assert.equal(findNode(tree, n => n.props?.className === 'bt-typing-label'), null, 'resuming text streaming hides the waiting row again')
  } finally {
    envPause.unmount()
  }

  // Part C: Live-observed mid-turn steer suppresses pre-steer transcript notes even when
  // browser clock leads host clock, and accepts post-steer notes even when browser clock lags.
  const envSteer = makeTimerEnv()
  try {
    const writer = { id: 'writer', sessionId: 'private-part', name: 'Writer', parts: [] }
    let liveState = { 'private-part': { 'agent:step-1': { label: 'Pre-steer shell', state: 'working', at: 99_000 } } }
    let steered = {}
    const makeProps = () => ({
      sessionId: 'private-part',
      away: false,
      useRoster: sel => sel({ byId: { 'private-part': writer, writer }, roomsById: {} }),
      useSessionStatus: sel => sel(new Map([['private-part', { running: true }]])),
      useLive: sel => sel(liveState),
      useWork: sel => sel({ turns: { 'private-part': 100 }, sessions: {}, steered }),
      actions: { clearLive() {}, reportError() {} },
    })

    // 1. Pre-steer note displays normally (client clock 99_000 >> host clock 500).
    let tree = envSteer.render(envSteer.React.createElement(envSteer.ActivityIndicator, makeProps()))
    tree = envSteer.render(envSteer.React.createElement(envSteer.ActivityIndicator, makeProps()))
    assert.match(textOf(findNode(tree, n => n.props?.className === 'bt-typing-label')), /Pre-steer shell/)

    // 2. Host confirms steer at host clock 500: existing pre-steer note (at: 99_000) is suppressed immediately after hold.
    steered = { 'private-part': 500 }
    envSteer.advance(1_000)
    tree = envSteer.render(envSteer.React.createElement(envSteer.ActivityIndicator, makeProps()))
    tree = envSteer.render(envSteer.React.createElement(envSteer.ActivityIndicator, makeProps()))
    assert.doesNotMatch(textOf(findNode(tree, n => n.props?.className === 'bt-typing-label')), /Pre-steer shell/, 'live steer must suppress pre-steer note even when browser clock is ahead of host clock')

    // 3. Post-steer note arrives with client clock lagging behind host clock (at: 10 < 500): must still show!
    liveState = {
      'private-part': {
        'agent:step-1': { label: 'Pre-steer shell', state: 'working', at: 99_000 },
        'tool:post-1': { label: 'Post-steer edit', state: 'working', at: 10 },
      },
    }
    envSteer.advance(1_000)
    tree = envSteer.render(envSteer.React.createElement(envSteer.ActivityIndicator, makeProps()))
    tree = envSteer.render(envSteer.React.createElement(envSteer.ActivityIndicator, makeProps()))
    assert.match(textOf(findNode(tree, n => n.props?.className === 'bt-typing-label')), /Post-steer edit/, 'post-steer note must surface even when browser clock lags host steeredAt')
  } finally {
    envSteer.unmount()
  }
})

test('ActivityIndicator renders localized DM Preparing tools before running becomes true and hides immediately on release', async () => {
  const { outputFiles: compFiles } = await build({
    stdin: {
      contents: [
        "import './src/client/locales/all.js'",
        "export { ActivityIndicator } from './src/client/activity-row.js'",
        "export { installLocale } from './src/client/i18n.js'",
      ].join('\n'),
      resolveDir: PLUGIN,
    },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const { React: baseReact, render: baseRender, unmount } = makeStatefulReact()
  const deferredEffects = []
  const pendingTimers = []
  const React = {
    ...baseReact,
    useEffect: (fn, deps) => baseReact.useEffect(() => {
      let cleanup
      deferredEffects.push(() => { cleanup = fn() })
      return () => { if (typeof cleanup === 'function') cleanup() }
    }, deps),
  }
  const render = (el) => {
    const tree = baseRender(el)
    while (deferredEffects.length > 0) deferredEffects.shift()()
    return tree
  }
  const compDom = new JSDOM('<!doctype html><body><div data-bt-flow id="flow"></div></body>')
  const compMod = { exports: {} }
  runInNewContext(compFiles[0].text, {
    module: compMod, exports: compMod.exports,
    document: compDom.window.document,
    window: { matchMedia: () => ({ matches: true }), addEventListener() {}, removeEventListener() {} },
    Element: compDom.window.Element,
    MutationObserver: compDom.window.MutationObserver,
    requestAnimationFrame: fn => setTimeout(fn, 0),
    cancelAnimationFrame: id => clearTimeout(id),
    setTimeout: (fn, ms = 0) => { pendingTimers.push({ fn, ms }); return pendingTimers.length },
    clearTimeout: () => {},
    require: name => (name === 'react' ? React : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  const { ActivityIndicator, installLocale } = compMod.exports
  const findNode = (node, pred) => {
    if (!node || typeof node !== 'object') return null
    if (pred(node)) return node
    for (const child of node.children ?? []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(textOf).join('')
  }

  let activeLocale = 'en'
  const dicts = new Map()
  const offLocale = installLocale({
    getLocale: () => ({ active: activeLocale, locales: [{ id: 'en', label: 'English' }, { id: 'zh', label: '中文' }] }),
    subscribe: () => () => {},
    addLanguage: () => () => {},
    register: (ns, locOrMap, dict) => {
      const pairs = typeof locOrMap === 'string' ? [[locOrMap, dict]] : Object.entries(locOrMap ?? {})
      if (!dicts.has(ns)) dicts.set(ns, new Map())
      for (const [loc, d] of pairs) dicts.get(ns).set(loc.toLowerCase(), d)
      return () => {}
    },
    bind: ns => (key) => (activeLocale !== 'en' ? dicts.get(ns)?.get(activeLocale.toLowerCase())?.[key] : undefined) ?? key,
  })

  const prepSince = Date.now() - 3_000
  let state = {
    running: false,
    work: { turns: {}, steered: {}, bots: { b1: { since: prepSince, tool: 'capabilities' } } },
  }
  const makeProps = (sessionId = 'b1-part-2') => ({
    sessionId,
    away: false,
    useRoster: sel => sel({
      byId: {
        b1: { id: 'b1', sessionId: 'b1-part-2', name: 'Chief', parts: ['b1', 'b1-part-1'] },
        'b1-part-1': { id: 'b1', sessionId: 'b1-part-2', name: 'Chief', parts: ['b1', 'b1-part-1'] },
        'b1-part-2': { id: 'b1', sessionId: 'b1-part-2', name: 'Chief', parts: ['b1', 'b1-part-1'] },
      },
      roomsById: {},
    }),
    useSessionStatus: sel => sel(new Map([[sessionId, { running: state.running }]])),
    useSession: sel => sel({ pendingSubmissions: [] }),
    useLive: sel => sel(state.live ?? {}),
    useWork: sel => sel(state.work),
    actions: { clearLive() {}, reportError() {} },
  })

  try {
    // 1. Pre-turn DM preparation (running: false, no [data-bt-running] slot yet) renders Preparing tools in English.
    let tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const rowEn = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.ok(rowEn, 'DM ActivityIndicator must render during pre-turn capabilities preparation even while running is false')
    assert.equal(textOf(findNode(rowEn, n => n.props?.className === 'bt-typing-label')), 'Preparing tools…')
    assert.match(textOf(findNode(rowEn, n => n.props?.className === 'bt-typing-time')), /^· (3|4)s$/)

    // 1b. Archived DM parts (both non-botId and archived Part 1 whose sessionId === bot.id) must NOT inherit active part's Preparing tools state.
    for (const archivedId of ['b1-part-1', 'b1']) {
      tree = render(React.createElement(ActivityIndicator, makeProps(archivedId)))
      for (const timer of pendingTimers.splice(0)) {
        if (timer.ms <= 200) timer.fn()
      }
      tree = render(React.createElement(ActivityIndicator, makeProps(archivedId)))
      assert.equal(findNode(tree, n => n.props?.className === 'bt-typing'), null, `archived DM part ${archivedId} must not show active part preparation status`)
    }

    // 2. Switching locale to Chinese localizes the preparation phrase without host hardcoding.
    activeLocale = 'zh'
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const rowZh = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.equal(textOf(findNode(rowZh, n => n.props?.className === 'bt-typing-label')), '正在准备工具…')

    // 3. Once preparation releases while still idle (running: false), the row hides immediately.
    state = { running: false, work: { turns: {}, steered: {}, bots: {} } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    for (const timer of pendingTimers.splice(0)) {
      if (timer.ms <= 200) timer.fn()
    }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    assert.equal(findNode(tree, n => n.props?.className === 'bt-typing'), null, 'DM ActivityIndicator must hide after preparation clears')

    // 4. Group-scoped capabilities preparation (roomId set) must NOT leak into the Bot's 1:1 DM activity row.
    state = { running: false, work: { turns: {}, steered: {}, bots: { b1: { since: prepSince, tool: 'capabilities', roomId: 'r1' } } } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    assert.equal(findNode(tree, n => n.props?.className === 'bt-typing'), null, 'group preparation must not leak into 1:1 DM activity row')

    // 5. Transition from DM preparing (running: false) directly into a live turn (running: true, prep cleared)
    // switches immediately off "Preparing tools" and uses the live turn's own start time.
    activeLocale = 'en'
    state = { running: false, work: { turns: {}, steered: {}, bots: { b1: { since: prepSince, tool: 'capabilities' } } } }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    assert.equal(textOf(findNode(tree, n => n.props?.className === 'bt-typing-label')), 'Preparing tools…')

    const liveTurnStart = Date.now() - 12_000
    state = {
      running: true,
      live: { 'b1-part-2': { c1: { kind: 'tool', label: 'Running shell', at: liveTurnStart + 1000 } } },
      work: { turns: { 'b1-part-2': liveTurnStart }, steered: {}, bots: {} },
    }
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    tree = render(React.createElement(ActivityIndicator, makeProps()))
    const rowLive = findNode(tree, n => n.props?.className === 'bt-typing')
    assert.ok(rowLive, 'ActivityIndicator stays visible when transitioning from prepare to live turn')
    const liveLabel = textOf(findNode(rowLive, n => n.props?.className === 'bt-typing-label'))
    assert.equal(liveLabel, 'Running shell…', 'live turn switches label off Preparing tools to running tool status')
    assert.match(textOf(findNode(rowLive, n => n.props?.className === 'bt-typing-time')), /^· (12|13)s$/, 'live turn keeps its own start time after prepare clears')
  } finally {
    offLocale()
    unmount()
  }
})
