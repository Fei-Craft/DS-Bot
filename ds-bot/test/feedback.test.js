import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    contents: "export { FeedbackPage } from './src/client/feedback.js'; export { noteClientError } from './src/client/diagnostics.js'",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const ISSUES = 'https://github.com/Fei-Craft/DS-Bot/issues/new'

// Settings → Feedback in a window whose `open` is `open`, with every state change kept.
function page(window) {
  const notes = []
  const react = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useMemo: make => make(),
  useCallback: fn => fn,
  useId: () => 'dv-id',
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    Fragment: 'fragment',
    useState: initial => [initial, (next) => { if (typeof next === 'string') notes.push(next) }],
    useEffect: () => {},
    useRef: current => ({ current }),
    useLayoutEffect: () => {},
  }
  const module = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, window, URL, URLSearchParams, setTimeout, clearTimeout,
    navigator: { clipboard: { writeText: () => Promise.resolve() } },
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom' || name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`no platform module ${name}`)
    },
  })
  const actions = { diagnostics: async () => ({ markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 }) }
  let pending
  const run = (promise) => { pending = promise; return promise }
  const tree = module.exports.FeedbackPage({ actions, run, Section: 'section', Row: 'row' })
  const find = node => (Array.isArray(node) ? node.flatMap(find) : node && typeof node === 'object' ? [...(node.props?.className === 'bt-fb-primary' ? [node] : []), ...find(node.children)] : [])
  return {
    notes,
    report: async () => {
      find(tree)[0].props.onClick()
      await pending
    },
  }
}

// 公开#182: the Desktop hands only an http(s) address to the system browser and returns
// null for every window.open. The blank window reserved for the issue got nothing, and
// the page said the browser blocked the new window.
test('on the Desktop, "Report on GitHub" hands the issue address to the system browser', async () => {
  const opened = []
  const window = { dshDesktop: { protocolVersion: 1 }, open: (url = '') => { opened.push(String(url)); return null } }
  const { notes, report } = page(window)
  await report()
  assert.equal(opened.length, 1)
  assert.ok(opened[0].startsWith(`${ISSUES}?template=bug.yml`))
  assert.equal(notes.some(note => /blocked the new window/.test(note)), false)
  assert.ok(notes.includes('Opened a new GitHub issue with the diagnostics filled in. Check it before you submit.'))
})

test('in a browser, the window reserved in the click gets the issue address', async () => {
  const reserved = { location: { href: '' } }
  const window = { open: () => reserved }
  const { notes, report } = page(window)
  await report()
  assert.equal(reserved.opener, null)
  assert.ok(reserved.location.href.startsWith(`${ISSUES}?template=bug.yml`))
  assert.ok(notes.includes('Opened a new GitHub issue with the diagnostics filled in. Check it before you submit.'))
})

test('in a browser that blocks the window, the page offers the link instead', async () => {
  const { notes, report } = page({ open: () => null })
  await report()
  assert.ok(notes.includes('The browser blocked the new window.'))
  assert.ok(notes.some(note => note.startsWith(`${ISSUES}?template=bug.yml`)))
})

test('on the DS Bot desktop app (dsBotApp), "Report on GitHub" opens directly without reserving about:blank', async () => {
  const opened = []
  const window = { dsBotApp: {}, open: (url = '') => { opened.push(String(url)); return null } }
  const { notes, report } = page(window)
  await report()
  assert.equal(opened.length, 1)
  assert.ok(opened[0].startsWith(`${ISSUES}?template=bug.yml`))
  assert.ok(notes.includes('Opened a new GitHub issue with the diagnostics filled in. Check it before you submit.'))
})

test('in an embedded host that denies about:blank on reserve, go() still calls window.open with the real URL', async () => {
  const opened = []
  const window = { open: (url = '') => { opened.push(String(url)); return null } }
  const { report } = page(window)
  await report()
  assert.equal(opened.length, 2)
  assert.equal(opened[0], '')
  assert.ok(opened[1].startsWith(`${ISSUES}?template=bug.yml`))
})

function mountFeedbackPage({ diagnostics, diagnosticsLog = async () => '', initialClientError = null, windowOpen = () => null, clipboardWrite = null }) {
  const states = new Map()
  const effects = new Map()
  let path = ''
  let idx = 0
  let seenStateSlots = new Set()
  let seenEffectSlots = new Set()
  const slot = () => `${path}#${idx++}`
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState(init) {
      const k = slot()
      seenStateSlots.add(k)
      if (!states.has(k)) states.set(k, typeof init === 'function' ? init() : init)
      return [states.get(k), next => states.set(k, typeof next === 'function' ? next(states.get(k)) : next)]
    },
    useRef(init) {
      const k = slot()
      seenStateSlots.add(k)
      if (!states.has(k)) states.set(k, { current: init })
      return states.get(k)
    },
    useEffect(fn, deps) {
      const k = slot()
      seenEffectSlots.add(k)
      const prev = effects.get(k)
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.()
        const cleanup = fn()
        effects.set(k, { deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
      }
    },
    useLayoutEffect(fn, deps) { return react.useEffect(fn, deps) },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'fb-id',
  }

  function render(node, prefix = 'r') {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => render(child, `${prefix}.${i}`))
    if (typeof node.type === 'function') {
      const prevPath = path
      const prevIdx = idx
      path = prefix
      idx = 0
      const out = node.type({ ...node.props, children: node.children })
      path = prevPath
      idx = prevIdx
      return render(out, `${prefix}>`)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => render(child, `${prefix}.${child?.props?.key ?? i}`)).filter(c => c !== null) }
  }

  const copiedTexts = []
  const module = { exports: {} }
  const window = { open: windowOpen, addEventListener: () => {}, removeEventListener: () => {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, window, URL, URLSearchParams, setTimeout, clearTimeout,
    navigator: {
      clipboard: {
        writeText: (text) => {
          copiedTexts.push(text)
          return clipboardWrite ? clipboardWrite(text) : Promise.resolve()
        },
      },
    },
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom' || name === '@deepseek-ai/dsh-client-ui-primitives') return {}
      throw new Error(`no platform module ${name}`)
    },
  })
  if (initialClientError) {
    module.exports.noteClientError('window', initialClientError)
  }
  const actions = { diagnostics, diagnosticsLog, diagnosticsClear: async () => {} }
  const runErrors = []
  let outerError = ''
  const run = promise => Promise.resolve(promise)
    .then(() => { outerError = ''; return true })
    .catch((failure) => { outerError = failure?.message ?? String(failure); runErrors.push(failure); return false })
  const Section = ({ title, action, children }) => react.createElement('section', null, react.createElement('h3', null, title), action ?? null, ...(children ?? []))
  const Row = ({ label, hint, children }) => react.createElement('div', { className: 'bt-set-row' }, react.createElement('span', null, label), hint ? react.createElement('span', null, hint) : null, ...(children ?? []))
  const draw = () => {
    seenStateSlots = new Set()
    seenEffectSlots = new Set()
    const tree = render(react.createElement(module.exports.FeedbackPage, { actions, run, Section, Row }))
    for (const [k, effect] of [...effects.entries()]) {
      if (!seenEffectSlots.has(k)) {
        effect.cleanup?.()
        effects.delete(k)
      }
    }
    for (const k of [...states.keys()]) {
      if (!seenStateSlots.has(k)) states.delete(k)
    }
    return tree
  }
  const unmount = () => {
    for (const effect of effects.values()) effect.cleanup?.()
    effects.clear()
    states.clear()
  }
  return { draw, unmount, runErrors, copiedTexts, getOuterError: () => outerError }
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const c of node) findNodes(c, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findNodes(c, pred, out)
  return out
}

function nodeText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  return (node.children ?? []).map(nodeText).join('')
}

test('FeedbackPage hides "No errors recorded." while diagnostics load and renders DelayedLoading skeleton', async () => {
  let resolveDiagnostics
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve) => { resolveDiagnostics = resolve }),
  })
  try {
    const immediate = mounted.draw()
    assert.doesNotMatch(nodeText(immediate), /No errors recorded\./, 'must not show empty state while loading')
    assert.equal(findNodes(immediate, n => n.props?.className?.includes('bt-fb-skel-row')).length, 0, 'skeleton stays hidden before 150ms')

    await new Promise(r => setTimeout(r, 180))
    const delayed = mounted.draw()
    assert.doesNotMatch(nodeText(delayed), /No errors recorded\./)
    const skel = findNodes(delayed, n => n.props?.className?.includes('bt-fb-skel-row'))[0]
    assert.ok(skel, 'DelayedLoading must render skeleton row after 150ms')
    assert.equal(skel.props.role, 'status')
    assert.equal(skel.props['aria-busy'], true)

    resolveDiagnostics({ markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))
    const loaded = mounted.draw()
    assert.match(nodeText(loaded), /Recent errors · 0/, 'loaded zero-error state shows count in header once report resolves')
    assert.equal(findNodes(loaded, n => n.props?.className?.includes('bt-fb-skel-row')).length, 0, 'skeleton clears once report resolves')
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage renders a retryable error row when initial diagnostics fetch fails and recovers on Retry', async () => {
  let fail = true
  let calls = 0
  const mounted = mountFeedbackPage({
    diagnostics: async () => {
      calls += 1
      if (fail) throw new Error('Diagnostics endpoint unavailable')
      return { markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 }
    },
  })
  try {
    mounted.draw()
    await new Promise(r => setTimeout(r, 0))
    const failed = mounted.draw()
    const failedText = nodeText(failed)
    assert.match(failedText, /Diagnostics endpoint unavailable/)
    assert.doesNotMatch(failedText, /No errors recorded\./)
    const retryBtn = findNodes(failed, n => n.type === 'button' && nodeText(n) === 'Retry')[0]
    assert.ok(retryBtn, 'failed diagnostics load must offer a Retry button')

    fail = false
    retryBtn.props.onClick()
    await new Promise(r => setTimeout(r, 0))
    const recovered = mounted.draw()
    assert.equal(calls, 2)
    assert.match(nodeText(recovered), /Recent errors · 0/)
    assert.doesNotMatch(nodeText(recovered), /Diagnostics endpoint unavailable/)
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage displays browserErrors immediately even while diagnostics are pending or failed', async () => {
  let rejectDiagnostics
  const mounted = mountFeedbackPage({
    initialClientError: 'Uncaught TypeError: boom',
    diagnostics: () => new Promise((_, reject) => { rejectDiagnostics = reject }),
  })
  try {
    const pendingTree = mounted.draw()
    assert.match(nodeText(pendingTree), /Uncaught TypeError: boom/, 'browserErrors must render immediately while pending')
    assert.doesNotMatch(nodeText(pendingTree), /No errors recorded\./)

    rejectDiagnostics(new Error('Diagnostics offline'))
    await new Promise(r => setTimeout(r, 0))
    const failedTree = mounted.draw()
    const failedText = nodeText(failedTree)
    assert.match(failedText, /Uncaught TypeError: boom/, 'browserErrors must remain visible when diagnostics fail')
    assert.match(failedText, /Diagnostics offline/)
    assert.doesNotMatch(failedText, /No errors recorded\./)
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage ignores stale diagnostics responses and errors from superseded requests', async () => {
  const deferred = []
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }),
  })
  try {
    const initial = mounted.draw()
    assert.equal(deferred.length, 1)

    // Trigger a newer diagnostics fetch (via Copy) while the initial fetch is still pending.
    const copyBtn = findNodes(initial, n => n.type === 'button' && nodeText(n) === 'Copy')[0]
    assert.ok(copyBtn)
    copyBtn.props.onClick()
    assert.equal(deferred.length, 2)

    // Resolve the newer request first.
    deferred[1].resolve({ markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))
    const afterNewer = mounted.draw()
    assert.match(nodeText(afterNewer), /Recent errors · 0/)

    // Reject the older superseded initial request; it must not overwrite the loaded state or show an error.
    deferred[0].reject(new Error('Stale initial timeout'))
    await new Promise(r => setTimeout(r, 0))
    const afterStale = mounted.draw()
    const afterStaleText = nodeText(afterStale)
    assert.doesNotMatch(afterStaleText, /Stale initial timeout/)
    assert.match(afterStaleText, /Recent errors · 0/)
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage surfaces loadError and Retry when Copy fails while initial diagnostics are still pending without duplicating outer run error', async () => {
  const deferred = []
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }),
    diagnosticsLog: () => Promise.reject(new Error('Log download failed')),
  })
  try {
    const initial = mounted.draw()
    assert.equal(deferred.length, 1)

    // User clicks Copy while initial diagnostics fetch is still pending.
    const copyBtn = findNodes(initial, n => n.type === 'button' && nodeText(n) === 'Copy')[0]
    assert.ok(copyBtn)
    copyBtn.props.onClick()
    assert.equal(deferred.length, 2)

    // The Copy-triggered diagnostics request fails while report is still null.
    deferred[1].reject(new Error('Copy diagnostics failed'))
    await new Promise(r => setTimeout(r, 0))
    const afterCopyFail = mounted.draw()
    const failText = nodeText(afterCopyFail)
    assert.match(failText, /Copy diagnostics failed/, 'Recent errors must surface the latest failure when report is still null')
    assert.equal(mounted.getOuterError(), '', 'must not duplicate diagnostics failure into outer Settings run banner while report is null')
    assert.equal(mounted.runErrors.length, 0)
    assert.doesNotMatch(failText, /No errors recorded\./)
    assert.equal(findNodes(afterCopyFail, n => n.props?.className?.includes('bt-fb-skel-row')).length, 0, 'must not remain stuck on skeleton')
    const retryBtn = findNodes(afterCopyFail, n => n.type === 'button' && nodeText(n) === 'Retry')[0]
    assert.ok(retryBtn, 'must offer a Retry button when report is still null after Copy failure')
    assert.equal(retryBtn.props.disabled, false, 'Retry button must be enabled once loading finishes')

    // Even if the superseded initial request rejects later, the error + Retry stays intact and outer run stays clean.
    deferred[0].reject(new Error('Superseded initial failure'))
    await new Promise(r => setTimeout(r, 0))
    const afterSuperseded = mounted.draw()
    assert.match(nodeText(afterSuperseded), /Copy diagnostics failed/)
    assert.doesNotMatch(nodeText(afterSuperseded), /Superseded initial failure/)
    assert.equal(mounted.getOuterError(), '')

    // Trigger an outer error via Download, then verify clicking Retry clears both local loadError and outer error on success.
    const downloadBtn = findNodes(afterSuperseded, n => n.type === 'button' && nodeText(n) === 'Download')[0]
    assert.ok(downloadBtn)
    downloadBtn.props.onClick()
    await new Promise(r => setTimeout(r, 0))
    assert.equal(mounted.getOuterError(), 'Log download failed')

    // Clicking Retry recovers cleanly and clears the outer error banner.
    retryBtn.props.onClick()
    assert.equal(deferred.length, 3)
    deferred[2].resolve({ markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))
    const recovered = mounted.draw()
    assert.match(nodeText(recovered), /Recent errors · 0/)
    assert.equal(mounted.getOuterError(), '', 'successful Retry must clear stale outer run error banner')

    // Once report is loaded, a subsequent Copy failure reports via outer run (single exit) while keeping loaded report visible,
    // and a superseded Copy failure does not overwrite the outer error banner.
    const copyAfterLoad = findNodes(recovered, n => n.type === 'button' && nodeText(n) === 'Copy')[0]
    copyAfterLoad.props.onClick()
    copyAfterLoad.props.onClick()
    assert.equal(deferred.length, 5)
    deferred[4].resolve({ markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(mounted.getOuterError(), '')
    deferred[3].reject(new Error('Superseded Copy failure'))
    await new Promise(r => setTimeout(r, 0))
    assert.equal(mounted.getOuterError(), '', 'superseded Copy failure must not pop up stale outer error banner')

    copyAfterLoad.props.onClick()
    assert.equal(deferred.length, 6)
    deferred[5].reject(new Error('Latest Copy failure'))
    await new Promise(r => setTimeout(r, 0))
    assert.equal(mounted.getOuterError(), 'Latest Copy failure', 'latest Copy failure after report loaded must surface via outer run')
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage ignores late diagnostics settlement after unmount', async () => {
  const deferred = []
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }),
  })
  const initial = mounted.draw()
  assert.equal(deferred.length, 1)
  const copyBtn = findNodes(initial, n => n.type === 'button' && nodeText(n) === 'Copy')[0]
  copyBtn.props.onClick()
  assert.equal(deferred.length, 2)

  mounted.unmount()

  // Settling in-flight requests after unmount must not throw or populate outer errors.
  deferred[0].resolve({ markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 })
  deferred[1].reject(new Error('Post-unmount failure'))
  await new Promise(r => setTimeout(r, 0))
  assert.equal(mounted.getOuterError(), '')
  assert.equal(mounted.runErrors.length, 0)
})

test('FeedbackPage Report on GitHub closes reserved window when diagnostics fail before load, are superseded, or reject after load', async () => {
  const deferred = []
  const reservedWindows = []
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }),
    windowOpen: () => {
      const win = { opener: 'initial', location: { href: '' }, closed: false, close() { this.closed = true } }
      reservedWindows.push(win)
      return win
    },
  })
  try {
    mounted.draw()
    assert.equal(deferred.length, 1)

    // 1. Initial load fails, then user clicks "Report on GitHub" and that fetch fails while report is still null.
    deferred[0].reject(new Error('Initial diagnostics offline'))
    await new Promise(r => setTimeout(r, 0))
    const failedTree = mounted.draw()
    const reportBtn = findNodes(failedTree, n => n.type === 'button' && nodeText(n) === 'Report on GitHub')[0]
    assert.ok(reportBtn)
    reportBtn.props.onClick()
    assert.equal(reservedWindows.length, 1)
    assert.equal(deferred.length, 2)
    deferred[1].reject(new Error('Issue diagnostics failed'))
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[0].closed, true, 'reserved window must close when fetchReport returns null on initial failure')
    assert.equal(reservedWindows[0].location.href, '')
    assert.equal(mounted.getOuterError(), '', 'initial failure must remain inline without duplicating outer run error')
    assert.match(nodeText(mounted.draw()), /Issue diagnostics failed/)

    // 2. Two overlapping "Report on GitHub" clicks: the superseded one rejects (returns null) and closes its reserved window;
    //    the newer one succeeds and navigates its reserved window.
    reportBtn.props.onClick()
    reportBtn.props.onClick()
    assert.equal(reservedWindows.length, 3)
    assert.equal(deferred.length, 4)
    deferred[3].resolve({ markdown: '| DS Bot | 0.1.6 |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[2].closed, false)
    assert.ok(reservedWindows[2].location.href.startsWith(`${ISSUES}?template=bug.yml`))
    deferred[2].reject(new Error('Superseded issue fetch'))
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[1].closed, true, 'superseded openIssue request must close its reserved window')
    assert.equal(mounted.getOuterError(), '')

    // 3. Once report is loaded, a subsequent "Report on GitHub" rejection must close its reserved window AND report via outer run.
    reportBtn.props.onClick()
    assert.equal(reservedWindows.length, 4)
    assert.equal(deferred.length, 5)
    deferred[4].reject(new Error('Post-load diagnostics timeout'))
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[3].closed, true, 'reserved window must close when fetchReport rejects after report is loaded')
    assert.equal(reservedWindows[3].location.href, '')
    assert.equal(mounted.getOuterError(), 'Post-load diagnostics timeout')

    // 4. If fetchReport resolves with a partial object missing markdown so issueUrl() throws in the fulfillment handler,
    //    the chained .catch() must still close the reserved window and report via outer run.
    reportBtn.props.onClick()
    assert.equal(reservedWindows.length, 5)
    assert.equal(deferred.length, 6)
    deferred[5].resolve({ issuesUrl: `${ISSUES}?${'x'.repeat(8000)}` })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[4].closed, true, 'reserved window must close when openIssue fulfillment handler throws')
    assert.equal(reservedWindows[4].location.href, '')
    assert.ok(mounted.getOuterError().length > 0, 'fulfillment error must still propagate to outer run')
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage ignores superseded and post-unmount diagnostics resolves so stale reports never leak to clipboard or GitHub', async () => {
  const deferred = []
  const reservedWindows = []
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }),
    windowOpen: () => {
      const win = { opener: 'initial', location: { href: '' }, closed: false, close() { this.closed = true } }
      reservedWindows.push(win)
      return win
    },
  })
  try {
    mounted.draw()
    assert.equal(deferred.length, 1)
    deferred[0].resolve({
      markdown: '| pre-clear |',
      issuesUrl: ISSUES,
      entries: [{ time: new Date().toISOString(), level: 'error', source: 'host', text: 'Pre-clear error' }],
      total: 1,
    })
    await new Promise(r => setTimeout(r, 0))
    const loadedTree = mounted.draw()

    // Click Report on GitHub, then supersede it by clicking Clear before it resolves.
    const reportBtn = findNodes(loadedTree, n => n.type === 'button' && nodeText(n) === 'Report on GitHub')[0]
    const clearBtn = findNodes(loadedTree, n => n.type === 'button' && nodeText(n) === 'Clear')[0]
    assert.ok(reportBtn && clearBtn)
    reportBtn.props.onClick()
    assert.equal(reservedWindows.length, 1)
    assert.equal(deferred.length, 2)

    clearBtn.props.onClick()
    await new Promise(r => setTimeout(r, 0))
    assert.equal(deferred.length, 3, 'Clear triggers a newer diagnostics fetch')

    // Superseded openIssue fetch resolves with stale pre-clear report: must return null, close tab, and not copy.
    deferred[1].resolve({ markdown: '| STALE-PRE-CLEAR |', issuesUrl: ISSUES, entries: [], total: 1 })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[0].closed, true, 'superseded openIssue must close its reserved window on stale resolve')
    assert.equal(reservedWindows[0].location.href, '', 'superseded openIssue must not navigate to GitHub with stale report')
    assert.equal(mounted.copiedTexts.length, 0, 'superseded openIssue must not copy stale report to clipboard')

    // Resolve the Clear-triggered load cleanly.
    deferred[2].resolve({ markdown: '| post-clear |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))

    // Start Copy and Report on GitHub, then unmount before either resolves.
    const postClearTree = mounted.draw()
    const copyBtn = findNodes(postClearTree, n => n.type === 'button' && nodeText(n) === 'Copy')[0]
    const reportBtn2 = findNodes(postClearTree, n => n.type === 'button' && nodeText(n) === 'Report on GitHub')[0]
    copyBtn.props.onClick()
    reportBtn2.props.onClick()
    assert.equal(deferred.length, 5)
    assert.equal(reservedWindows.length, 2)

    mounted.unmount()
    deferred[3].resolve({ markdown: '| POST-UNMOUNT-COPY |', issuesUrl: ISSUES, entries: [], total: 0 })
    deferred[4].resolve({ markdown: '| POST-UNMOUNT-ISSUE |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[1].closed, true, 'post-unmount openIssue must close its reserved window on resolve')
    assert.equal(reservedWindows[1].location.href, '')
    assert.equal(mounted.copiedTexts.length, 0, 'post-unmount Copy/Report must not copy diagnostics to clipboard')
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage handles empty error messages and synchronous throws in actions.diagnostics() without getting stuck or leaking tabs', async () => {
  let mode = 'empty'
  const reservedWindows = []
  const mounted = mountFeedbackPage({
    diagnostics: () => {
      if (mode === 'empty') return Promise.reject(new Error(''))
      if (mode === 'sync-throw') throw new Error('Sync diagnostics crash')
      return Promise.resolve({ markdown: '| ok |', issuesUrl: ISSUES, entries: [], total: 0 })
    },
    windowOpen: () => {
      const win = { opener: 'initial', location: { href: '' }, closed: false, close() { this.closed = true } }
      reservedWindows.push(win)
      return win
    },
  })
  try {
    mounted.draw()
    await new Promise(r => setTimeout(r, 0))
    const emptyErrTree = mounted.draw()
    assert.match(nodeText(emptyErrTree), /Request failed/, 'empty error message must fall back to generic error text')
    const retryBtn = findNodes(emptyErrTree, n => n.type === 'button' && nodeText(n) === 'Retry')[0]
    assert.ok(retryBtn, 'empty error message must still render Retry instead of sticking on skeleton')

    // Synchronous throw during openIssue while report === null must be caught, surface loadError, and close reserved tab.
    mode = 'sync-throw'
    const reportBtn = findNodes(emptyErrTree, n => n.type === 'button' && nodeText(n) === 'Report on GitHub')[0]
    assert.doesNotThrow(() => reportBtn.props.onClick())
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows.length, 1)
    assert.equal(reservedWindows[0].closed, true, 'reserved tab must close when actions.diagnostics throws synchronously')
    assert.match(nodeText(mounted.draw()), /Sync diagnostics crash/)

    // Retry recovers cleanly.
    mode = 'ok'
    const retryBtn2 = findNodes(mounted.draw(), n => n.type === 'button' && nodeText(n) === 'Retry')[0]
    retryBtn2.props.onClick()
    await new Promise(r => setTimeout(r, 0))
    assert.match(nodeText(mounted.draw()), /Recent errors · 0/)
  } finally {
    mounted.unmount()
  }
})

test('FeedbackPage clears stale loadError while Copy retries initial diagnostics and treats falsy/missing diagnostics as errors', async () => {
  // 1. After initial failure, clicking Copy clears stale loadError & Retry while in flight and shows DelayedLoading skeleton.
  const deferred = []
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }),
  })
  try {
    mounted.draw()
    deferred[0].reject(new Error('Initial diagnostics offline'))
    await new Promise(r => setTimeout(r, 0))
    const failed = mounted.draw()
    assert.match(nodeText(failed), /Initial diagnostics offline/)
    assert.ok(findNodes(failed, n => n.type === 'button' && nodeText(n) === 'Retry')[0])

    const copyBtn = findNodes(failed, n => n.type === 'button' && nodeText(n) === 'Copy')[0]
    copyBtn.props.onClick()
    const inFlight = mounted.draw()
    assert.doesNotMatch(nodeText(inFlight), /Initial diagnostics offline/, 'stale loadError must clear while Copy retries initial fetch')
    assert.equal(findNodes(inFlight, n => n.type === 'button' && nodeText(n) === 'Retry').length, 0, 'Retry button must not remain clickable while Copy fetch is in flight')

    await new Promise(r => setTimeout(r, 180))
    const delayed = mounted.draw()
    assert.equal(findNodes(delayed, n => n.props?.className?.includes('bt-fb-skel-row')).length, 1, 'delayed skeleton must render while Copy retries initial fetch')

    // Falsy resolution must surface Request failed + Retry instead of sticking on skeleton.
    deferred[1].resolve(null)
    await new Promise(r => setTimeout(r, 0))
    const afterFalsy = mounted.draw()
    assert.match(nodeText(afterFalsy), /Request failed/)
    assert.ok(findNodes(afterFalsy, n => n.type === 'button' && nodeText(n) === 'Retry')[0])
  } finally {
    mounted.unmount()
  }

  // 2. Missing actions.diagnostics surfaces Request failed + Retry instead of permanent skeleton.
  const missing = mountFeedbackPage({ diagnostics: undefined })
  try {
    missing.draw()
    await new Promise(r => setTimeout(r, 0))
    const tree = missing.draw()
    assert.match(nodeText(tree), /Request failed/)
    assert.ok(findNodes(tree, n => n.type === 'button' && nodeText(n) === 'Retry')[0])
  } finally {
    missing.unmount()
  }
})

test('FeedbackPage aborts openIssue and copyReport if superseded or unmounted while clipboard write is pending', async () => {
  const deferred = []
  const clipboardDeferred = []
  const reservedWindows = []
  const mounted = mountFeedbackPage({
    diagnostics: () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }),
    windowOpen: () => {
      const win = { opener: 'initial', location: { href: '' }, closed: false, close() { this.closed = true } }
      reservedWindows.push(win)
      return win
    },
    clipboardWrite: () => new Promise((resolve, reject) => { clipboardDeferred.push({ resolve, reject }) }),
  })
  try {
    mounted.draw()
    deferred[0].resolve({
      markdown: '| pre-clear |',
      issuesUrl: ISSUES,
      entries: [{ time: new Date().toISOString(), level: 'error', source: 'host', text: 'Pre-clear error' }],
      total: 1,
    })
    await new Promise(r => setTimeout(r, 0))
    const loadedTree = mounted.draw()

    // 1. openIssue superseded by Clear while await copy(...) is still pending: must close reserved window and not navigate.
    const reportBtn = findNodes(loadedTree, n => n.type === 'button' && nodeText(n) === 'Report on GitHub')[0]
    const clearBtn = findNodes(loadedTree, n => n.type === 'button' && nodeText(n) === 'Clear')[0]
    assert.ok(reportBtn && clearBtn)
    reportBtn.props.onClick()
    assert.equal(reservedWindows.length, 1)
    assert.equal(deferred.length, 2)
    deferred[1].resolve({ markdown: '| STALE-ISSUE-COPY |', issuesUrl: ISSUES, entries: [], total: 1 })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(clipboardDeferred.length, 1, 'openIssue must pause at pending clipboard write')

    clearBtn.props.onClick()
    await new Promise(r => setTimeout(r, 0))
    assert.equal(deferred.length, 3, 'Clear triggers a newer diagnostics fetch advancing latestRef')
    deferred[2].resolve({
      markdown: '| post-clear |',
      issuesUrl: ISSUES,
      entries: [{ time: new Date().toISOString(), level: 'error', source: 'host', text: 'Follow-up error' }],
      total: 1,
    })
    await new Promise(r => setTimeout(r, 0))

    clipboardDeferred[0].resolve()
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[0].closed, true, 'superseded openIssue must close reserved window after pending clipboard write settles')
    assert.equal(reservedWindows[0].location.href, '', 'superseded openIssue must not navigate to GitHub after pending clipboard write settles')
    const afterOpenRace = mounted.draw()
    assert.match(nodeText(afterOpenRace), /Cleared the error log\./)
    assert.doesNotMatch(nodeText(afterOpenRace), /Opened a new GitHub issue/)

    // 2. copyReport superseded by Clear while await copy(...) is still pending: must not overwrite note or open preview.
    const copyBtn = findNodes(afterOpenRace, n => n.type === 'button' && nodeText(n) === 'Copy')[0]
    const clearBtn2 = findNodes(afterOpenRace, n => n.type === 'button' && nodeText(n) === 'Clear')[0]
    copyBtn.props.onClick()
    assert.equal(deferred.length, 4)
    deferred[3].resolve({ markdown: '| STALE-COPY |', issuesUrl: ISSUES, entries: [], total: 1 })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(clipboardDeferred.length, 2)

    clearBtn2.props.onClick()
    await new Promise(r => setTimeout(r, 0))
    assert.equal(deferred.length, 5)
    deferred[4].resolve({ markdown: '| post-clear-2 |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))

    // Reject clipboard write so copy() resolves false; stale copyReport must still ignore it and not set note/preview.
    clipboardDeferred[1].reject(new Error('Clipboard denied'))
    await new Promise(r => setTimeout(r, 0))
    const afterCopyRace = mounted.draw()
    assert.match(nodeText(afterCopyRace), /Cleared the error log\./)
    assert.doesNotMatch(nodeText(afterCopyRace), /Could not copy/)
    assert.equal(findNodes(afterCopyRace, n => n.type === 'pre').length, 0, 'superseded copyReport must not open diagnostics preview')

    // 3. openIssue unmounted while await copy(...) is still pending: must close reserved window and not navigate.
    const reportBtn2 = findNodes(afterCopyRace, n => n.type === 'button' && nodeText(n) === 'Report on GitHub')[0]
    reportBtn2.props.onClick()
    assert.equal(reservedWindows.length, 2)
    assert.equal(deferred.length, 6)
    deferred[5].resolve({ markdown: '| UNMOUNT-ISSUE |', issuesUrl: ISSUES, entries: [], total: 0 })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(clipboardDeferred.length, 3)

    mounted.unmount()
    clipboardDeferred[2].resolve()
    await new Promise(r => setTimeout(r, 0))
    assert.equal(reservedWindows[1].closed, true, 'unmounted openIssue must close reserved window after pending clipboard write settles')
    assert.equal(reservedWindows[1].location.href, '')
    assert.equal(mounted.runErrors.length, 0)
  } finally {
    mounted.unmount()
  }
})
