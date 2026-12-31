// #2418: SchedulesPage / BotSchedules / ScheduleSummary must offer one-click
// enablement when the host's DSH schedule plugin is off, surface load errors with
// Retry instead of sticking on "Loading…", and show real startup diagnostics.
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function loadSchedulesModule() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { SchedulesPage, BotSchedules, ScheduleSummary } from './src/client/schedules.js'",
      resolveDir: join(repoRoot, 'ds-bot'),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  return outputFiles[0].text
}

function makeReact() {
  const states = new Map()
  const refs = new Map()
  const effects = []
  const cleanups = []
  let path = ''
  let idx = 0

  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false && c !== true)
      const mergedProps = props ? { ...props } : {}
      if (flat.length > 0 && mergedProps.children === undefined) mergedProps.children = flat.length === 1 ? flat[0] : flat
      return {
        type,
        props: mergedProps,
        children: flat,
      }
    },
    useState(init) {
      const key = `${path}#${idx++}`
      if (!states.has(key)) states.set(key, typeof init === 'function' ? init() : init)
      const set = (next) => {
        const prev = states.get(key)
        states.set(key, typeof next === 'function' ? next(prev) : next)
      }
      return [states.get(key), set]
    },
    useRef(init) {
      const key = `${path}#${idx++}`
      if (!refs.has(key)) refs.set(key, { current: init })
      return refs.get(key)
    },
    useEffect(fn, deps) {
      const key = `${path}#${idx++}`
      if (deps !== undefined && deps.length === 0 && refs.has(`eff:${key}`)) return
      refs.set(`eff:${key}`, true)
      effects.push(fn)
    },
    useLayoutEffect(fn, deps) { React.useEffect(fn, deps) },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useId() { return 'bt-sched-id' },
  }

  function renderNode(node, p = 'root') {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, i) => renderNode(child, `${p}[${i}]`))
    if (typeof node.type === 'function') {
      const prevPath = path
      const prevIdx = idx
      path = `${p}/${node.type.name || 'fn'}`
      idx = 0
      const out = node.type(node.props)
      path = prevPath
      idx = prevIdx
      return renderNode(out, `${p}/${node.type.name || 'fn'}`)
    }
    return { ...node, children: (node.children ?? []).map((child, i) => renderNode(child, `${p}.${i}`)) }
  }

  return {
    React,
    render(el) {
      const tree = renderNode(el)
      while (effects.length > 0) {
        const fn = effects.shift()
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      return tree
    },
    unmount() {
      let firstError = null
      while (cleanups.length > 0) {
        try { cleanups.pop()() } catch (error) { firstError ??= error }
      }
      if (firstError) throw firstError
    },
  }
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

const tick = () => new Promise(resolve => setImmediate(resolve))
const ROSTER = {
  bots: [{ id: 'b1', name: 'Chief', color: 'deepseek', avatar: { shape: 'whale' } }],
  rooms: [],
  byId: { b1: { id: 'b1', name: 'Chief' } },
  roomsById: {},
}

test('SchedulesPage surfaces load errors with Retry instead of hanging on Loading…', async (t) => {
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let fail = true
  let calls = 0
  const actions = {
    schedules: async () => {
      calls += 1
      if (fail) throw new Error('Host temporarily unreachable')
      return { available: true, canPause: true, tasks: [] }
    },
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  const first = harness.render(el())
  assert.equal(first, null, 'DelayedLoading must not flash immediate Loading… text before 150ms')
  await tick()
  await tick()
  const failed = harness.render(el())
  assert.match(textOf(failed), /Host temporarily unreachable/)
  const retryBtn = findAll(failed, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn, 'failed load must offer a Retry button')

  fail = false
  retryBtn.props.onClick()
  await tick()
  await tick()
  const recovered = harness.render(el())
  assert.equal(calls, 2)
  assert.match(textOf(recovered), /Scheduled tasks · /)
})

test('SchedulesPage renders DelayedLoading skeleton card instead of immediate Loading… text while pending', async (t) => {
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  const actions = {
    schedules: () => new Promise(() => {}),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  const immediate = harness.render(el())
  assert.equal(immediate, null, 'SchedulesPage must stay silent during the 150ms DelayedLoading window')

  await new Promise(r => setTimeout(r, 180))
  const delayed = harness.render(el())
  const skelCard = findAll(delayed, n => n.props?.className?.includes('bt-task-skel-card'))[0]
  assert.ok(skelCard, 'SchedulesPage must render skeleton card after 150ms')
  assert.equal(delayed.props.role, 'status')
  assert.equal(delayed.props['aria-busy'], true)
  assert.doesNotMatch(textOf(delayed), /Loading…/, 'skeleton must replace plain Loading… text')
})

test('SchedulesPage falls back to generic error message with Retry when schedules() rejects with empty message', async (t) => {
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  const actions = {
    schedules: () => Promise.reject(new Error('')),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  harness.render(el())
  await tick()
  await tick()
  const failed = harness.render(el())
  assert.match(textOf(failed), /Request failed/, 'empty error message must fall back to generic error text')
  const retryBtn = findAll(failed, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn, 'empty error rejection must still offer a Retry button instead of sticking on skeleton')
})

test('SchedulesPage catches synchronous throws and falsy/missing schedules() results and recovers on Retry', async (t) => {
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let step = 0
  const actions = {
    schedules: () => {
      step += 1
      if (step === 1) throw new Error('Sync schedules crash')
      if (step === 2) return Promise.resolve(undefined)
      return Promise.resolve({ available: true, canPause: true, tasks: [] })
    },
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  assert.doesNotThrow(() => harness.render(el()))
  await tick()
  await tick()
  const afterSync = harness.render(el())
  assert.match(textOf(afterSync), /Sync schedules crash/)
  const retry1 = findAll(afterSync, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retry1)

  retry1.props.onClick()
  await tick()
  await tick()
  const afterFalsy = harness.render(el())
  assert.match(textOf(afterFalsy), /Request failed/, 'undefined schedules() resolution must surface error instead of sticking on skeleton')
  const retry2 = findAll(afterFalsy, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retry2)

  retry2.props.onClick()
  await tick()
  await tick()
  const recovered = harness.render(el())
  assert.equal(step, 3)
  assert.match(textOf(recovered), /Scheduled tasks · /)
})

test('SchedulesPage retry() keeps the error and Retry button visible when document.hidden is true', async (t) => {
  const prevDocument = globalThis.document
  const listeners = new Map()
  const fakeDoc = {
    hidden: false,
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
  }
  globalThis.document = fakeDoc
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      if (prevDocument === undefined) delete globalThis.document
      else globalThis.document = prevDocument
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let calls = 0
  const actions = {
    schedules: async () => {
      calls += 1
      if (calls === 1) throw new Error('Initial schedules failure')
      return { available: true, canPause: true, tasks: [] }
    },
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  harness.render(el())
  await tick()
  await tick()
  const failed = harness.render(el())
  assert.equal(calls, 1)
  assert.match(textOf(failed), /Initial schedules failure/)
  const retryBtn = findAll(failed, n => n.type === 'button' && textOf(n) === 'Retry')[0]
  assert.ok(retryBtn)

  // Triggering retry while document.hidden is true must skip the fetch AND preserve the error UI.
  fakeDoc.hidden = true
  retryBtn.props.onClick()
  const stillFailed = harness.render(el())
  assert.equal(calls, 1, 'retry must not fetch while document.hidden is true')
  assert.match(textOf(stillFailed), /Initial schedules failure/, 'error must remain visible when retry is skipped due to document.hidden')
  assert.ok(findAll(stillFailed, n => n.type === 'button' && textOf(n) === 'Retry')[0], 'Retry button must remain available')

  // Once visible again, retry clears the error, fetches, and recovers.
  fakeDoc.hidden = false
  retryBtn.props.onClick()
  await tick()
  await tick()
  const recovered = harness.render(el())
  assert.equal(calls, 2)
  assert.match(textOf(recovered), /Scheduled tasks · /)
})

test('SchedulesPage enables a disabled DSH schedule plugin in one click and opens TaskForm when started for a Bot', async (t) => {
  const prevWindow = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
  }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame
      else globalThis.requestAnimationFrame = prevRaf
      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame
      else globalThis.cancelAnimationFrame = prevCancelRaf
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let enabled = false
  let enableCalls = 0
  const actions = {
    schedules: async () => (enabled
      ? { available: true, canPause: true, tasks: [] }
      : { available: false, tasks: [], canEnable: true, reason: 'disabled' }),
    scheduleEnable: async () => {
      enableCalls += 1
      enabled = true
      return { available: true, canPause: true, tasks: [] }
    },
    scheduleCreate: async () => ({ available: true, canPause: true, tasks: [] }),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions, start: 'b1' })
  harness.render(el())
  await tick()
  await tick()
  const off = harness.render(el())
  assert.match(textOf(off), /Scheduled tasks are off/)
  const enableBtn = findAll(off, n => n.type === 'button' && n.props['data-tour'] === 'open-plugins')[0]
  assert.ok(enableBtn, 'one-click enable button must keep data-tour="open-plugins" for SettingsTour')
  assert.equal(textOf(enableBtn), 'Turn on scheduled tasks')

  enableBtn.props.onClick()
  await tick()
  await tick()
  const on = harness.render(el())
  assert.equal(enableCalls, 1)
  // Because `start="b1"` was passed, enabling immediately reveals the create form.
  const form = findAll(on, n => n.type === 'form')[0]
  assert.ok(form, 'enabling scheduled tasks should immediately reveal TaskForm when opened with a target Bot')
})

test('SchedulesPage shows startup failure diagnostics instead of the obsolete Automation tasks prompt', async (t) => {
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => harness.unmount())
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  const actions = {
    schedules: async () => ({ available: false, tasks: [], reason: 'error', error: 'corrupt_schedule_log' }),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  harness.render(el())
  await tick()
  await tick()
  const tree = harness.render(el())
  assert.match(textOf(tree), /Scheduled tasks failed to start/)
  assert.match(textOf(tree), /corrupt_schedule_log/)
  assert.match(textOf(tree), /Restart DS Bot, or refresh status after fixing the issue\./)
  const refreshBtn = findAll(tree, n => n.type === 'button' && textOf(n) === 'Refresh status')[0]
  assert.ok(refreshBtn, 'startup failure must offer Refresh status')
  assert.equal(refreshBtn.props['data-tour'], undefined, 'error Refresh status button must not hijack SettingsTour anchor')
  assert.equal(textOf(tree).includes('Turn on Automation tasks in DSH'), false)
})

test('useSchedulesState ignores stale in-flight poll responses after scheduleEnable and reschedules fast polling on pending:true', async (t) => {
  const scheduledDelays = []
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  let nextTimerId = 1
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++
    scheduledDelays.push(ms)
    timers.set(id, fn)
    return id
  }
  globalThis.clearTimeout = (id) => { timers.delete(id) }

  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  let resolvePoll1
  let pollCount = 0
  const actions = {
    schedules: () => {
      pollCount += 1
      if (pollCount === 1) return Promise.resolve({ available: false, tasks: [], canEnable: true, reason: 'disabled' })
      if (pollCount === 2) return new Promise((resolve) => { resolvePoll1 = resolve })
      return Promise.resolve({ available: true, canPause: true, tasks: [] })
    },
    scheduleEnable: async () => ({ available: false, tasks: [], pending: true }),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  harness.render(el())
  await tick()
  await tick()
  const off = harness.render(el())
  assert.equal(scheduledDelays.at(-1), 30_000, 'idle disabled state schedules 30s poll')

  // Trigger a second poll (e.g. via timer) that stays in-flight while user clicks enable.
  const pendingTimerFn = [...timers.values()].at(-1)
  timers.clear()
  pendingTimerFn()
  assert.equal(pollCount, 2)

  // User clicks enable -> resolves with pending:true while poll #2 is still in flight.
  const enableBtn = findAll(off, n => n.type === 'button' && textOf(n) === 'Turn on scheduled tasks')[0]
  enableBtn.props.onClick()
  await tick()
  await tick()
  const starting = harness.render(el())
  assert.match(textOf(starting), /Starting scheduled tasks…/)

  // Now the stale poll #2 resolves with the old disabled snapshot; it must NOT overwrite pending:true,
  // and the next poll timer must be shortened to 1000ms (PENDING_POLL_MS).
  resolvePoll1({ available: false, tasks: [], canEnable: true, reason: 'disabled' })
  await tick()
  await tick()
  const stillStarting = harness.render(el())
  assert.match(textOf(stillStarting), /Starting scheduled tasks…/)
  assert.equal(scheduledDelays.at(-1), 1_000, 'pending:true must shorten polling interval to 1s')
})

test('BotSchedules and ScheduleSummary handle restartRequired, pending, readOnly, and locked-disabled consistently', async (t) => {
  const code = await loadSchedulesModule()
  for (const [label, view, roster, expectText, expectButtonDisabled, expectNoButton] of [
    ['restartRequired', { available: false, tasks: [], restartRequired: true }, ROSTER, /Restart DS Bot for scheduled tasks to take effect\./, false, true],
    ['pending', { available: false, tasks: [], pending: true }, ROSTER, /Starting scheduled tasks…/, false, true],
    ['readOnly', { available: false, tasks: [], canEnable: true, reason: 'disabled' }, { ...ROSTER, readOnly: 'Another window owns the team' }, /Scheduled tasks are off/, true, false],
    ['locked-disabled', { available: false, tasks: [], reason: 'disabled' }, ROSTER, /Scheduled tasks are off/, false, true],
  ]) {
    const harness = makeReact()
    t.after(() => harness.unmount())
    const mod = { exports: {} }
    new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
      id === 'react-dom' ? { createPortal: el => el } : harness.React
    ))
    const { BotSchedules, ScheduleSummary } = mod.exports
    const actions = {
      schedules: async () => view,
      scheduleEnable: async () => view,
      openSettings() {},
    }
    const bot = ROSTER.bots[0]
    const tree = harness.React.createElement(harness.React.Fragment, null,
      harness.React.createElement(BotSchedules, { bot, roster, actions }),
      harness.React.createElement(ScheduleSummary, { bot, actions }))
    harness.render(tree)
    await tick()
    await tick()
    const rendered = harness.render(tree)
    const text = textOf(rendered)
    assert.match(text, expectText, `${label}: expected text`)
    assert.equal(text.includes('Open Plugins'), false, `${label}: must not fall back to Open Plugins`)
    const enableBtns = findAll(rendered, n => n.type === 'button' && textOf(n) === 'Turn on scheduled tasks')
    if (expectNoButton) assert.equal(enableBtns.length, 0, `${label}: must not render enable button`)
    else assert.equal(enableBtns[0]?.props.disabled, expectButtonDisabled, `${label}: button disabled state`)
  }
})

test('SchedulesPage supports Check script mode, dry-run testing, telemetry badge, and Run check now', async (t) => {
  const prevWindow = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  globalThis.window = {
    innerWidth: 1200,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
  }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  const code = await loadSchedulesModule()
  const harness = makeReact()
  t.after(() => {
    try { harness.unmount() } finally {
      if (prevWindow === undefined) delete globalThis.window
      else globalThis.window = prevWindow
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame
      else globalThis.requestAnimationFrame = prevRaf
      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame
      else globalThis.cancelAnimationFrame = prevCancelRaf
    }
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
    id === 'react-dom' ? { createPortal: el => el } : harness.React
  ))
  const { SchedulesPage } = mod.exports

  const createdPayloads = []
  const testedPayloads = []
  const runCalls = []
  const scriptTask = {
    id: 'sc_ci1',
    mode: 'script',
    kind: 'every',
    everySeconds: 300,
    title: 'CI Watch',
    script: 'return null;',
    prompt: '',
    status: 'active',
    state: 'scheduled',
    scheduledAt: '2030-01-01T00:05:00.000Z',
    botId: 'b1',
    sessionId: 'b1',
    checkCount: 12,
    triggerCount: 1,
    lastSummary: 'All checks green',
  }
  const actions = {
    schedules: async () => ({ available: true, scriptAvailable: true, canPause: true, tasks: [scriptTask] }),
    scheduleCreate: async (payload) => {
      createdPayloads.push(payload)
      return { available: true, scriptAvailable: true, canPause: true, tasks: [scriptTask] }
    },
    scheduleTest: async (draft) => {
      testedPayloads.push(draft)
      return { result: { outcome: 'noop', summary: 'CI green', durationMs: 37 } }
    },
    scheduleRun: async (id, dryRun) => {
      runCalls.push({ id, dryRun })
      return {
        result: { outcome: 'noop', summary: 'Still green', durationMs: 41 },
        view: { available: true, scriptAvailable: true, canPause: true, tasks: [{ ...scriptTask, checkCount: 13 }] },
      }
    },
    schedulePause: async () => ({ available: true, scriptAvailable: true, canPause: true, tasks: [scriptTask] }),
    scheduleDelete: async () => ({ available: true, scriptAvailable: true, canPause: true, tasks: [] }),
    openSettings() {},
  }
  const el = () => harness.React.createElement(SchedulesPage, { roster: ROSTER, actions })
  harness.render(el())
  await tick()
  await tick()

  const list = harness.render(el())
  const listText = textOf(list)
  assert.match(listText, /CI Watch/)
  assert.match(listText, /Check script/)
  assert.match(listText, /Checked 12 · Woke 1/)

  // Click Run check now -> shows inline 0-token outcome.
  const runBtn = findAll(list, n => n.type === 'button' && n.props['aria-label'] === 'Run check now')[0]
  assert.ok(runBtn, 'script task row must render Run check now button')
  runBtn.props.onClick()
  await tick()
  await tick()
  const afterRun = harness.render(el())
  assert.deepEqual(runCalls, [{ id: 'sc_ci1', dryRun: false }])
  assert.match(textOf(afterRun), /No action needed · 0 tokens · Still green · 41 ms/)

  // Open New task form and switch Mode to Check script.
  const newBtn = findAll(afterRun, n => n.type === 'button' && textOf(n).includes('New task'))[0]
  assert.ok(newBtn)
  newBtn.props.onClick()
  const formView = harness.render(el())
  const scriptModeBtn = findAll(formView, n => n.type === 'button' && textOf(n) === 'Check script')[0]
  assert.ok(scriptModeBtn, 'TaskForm must show Check script mode toggle when scriptAvailable is true')
  scriptModeBtn.props.onClick()
  const scriptForm = harness.render(el())

  const scriptArea = findAll(scriptForm, n => n.type === 'textarea')[0]
  scriptArea.props.onChange({ target: { value: 'return null;' } })
  const withCode = harness.render(el())
  const testBtn = findAll(withCode, n => n.type === 'button' && textOf(n) === 'Test check')[0]
  assert.ok(testBtn, 'script mode form must show Test check button')
  testBtn.props.onClick()
  await tick()
  await tick()
  const afterTest = harness.render(el())
  assert.equal(testedPayloads.length, 1)
  assert.match(textOf(afterTest), /No action needed · 0 tokens · CI green · 37 ms/)
})
