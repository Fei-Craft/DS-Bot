import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { cleanActivityLine, hasInterleavedBlocks, isLastReasoningStep, opensReply, stepActivity, stepLiveActivity, stepSegments, thinkingStep, turnActivity, turnReasoning } from '../src/client/turn-reasoning.js'

const step = (n, blocks, status = 'settled') => ({ turn: 1, step: n, status, blocks })
const think = text => ({ kind: 'reasoning', text })
const tool = { kind: 'tool-call', name: 'read' }

test('a long tool Turn shows its reasoning once, on the last step, in order', () => {
  const steps = Array.from({ length: 24 }, (_, i) => step(i + 1, [think(`Reasoning ${i + 1}`), tool]))
  const shown = steps.map(current => turnReasoning(steps, current))
  assert.equal(shown.filter(Boolean).length, 1)
  assert.equal(shown[23], steps.map((_, i) => `Reasoning ${i + 1}`).join('\n\n'))
})

test('the row sits on the last step with reasoning, next to the reply', () => {
  const steps = [step(1, [{ kind: 'text', text: 'Looking' }, tool]), step(2, [think('B'), tool]), step(3, [think('C'), { kind: 'text', text: 'Done' }])]
  assert.deepEqual(steps.map(current => turnReasoning(steps, current)), ['', '', 'B\n\nC'])
  // A Turn whose only reasoning step came first keeps the row there.
  const early = [step(1, [think('B'), tool]), step(2, [tool]), step(3, [{ kind: 'text', text: 'Done' }])]
  assert.deepEqual(early.map(current => turnReasoning(early, current)), ['B', '', ''])
})

test('reasoning still in progress shows while its step thinks', () => {
  const steps = [step(1, [think('A'), tool]), step(2, [think('B')], 'running')]
  assert.equal(turnReasoning(steps, steps[0]), '')
  assert.equal(turnReasoning(steps, steps[1]), 'A\n\nB')
  assert.equal(turnReasoning([step(1, [think('A')], 'running')], step(1, [think('A')], 'running')), 'A')
  steps[1].blocks.push({ kind: 'text', text: 'Reply' })
  assert.equal(turnReasoning(steps, steps[1]), 'A\n\nB')
})

test('the live step is the one still thinking', () => {
  const steps = [step(1, [think('A'), tool]), step(2, [think('B')], 'running')]
  assert.equal(thinkingStep(steps), steps[1])
  // Reasoning that moved on to its reply no longer ticks.
  steps[1].blocks.push({ kind: 'text', text: 'Reply' })
  assert.equal(thinkingStep(steps), undefined)
  // A running step without reasoning yet is not thinking either.
  assert.equal(thinkingStep([step(3, [tool], 'running')]), undefined)
  assert.equal(thinkingStep(steps.slice(0, 1)), undefined)
})

test('a `<signature>` block at the head of reasoning never shows', () => {
  // A signature alone leaves nothing to show, like DSH's hidden reasoning row.
  assert.equal(turnReasoning([], step(1, [think('<signature>abc123</signature>')])), '')
  assert.equal(turnReasoning([], step(1, [think('<signature>abc123</signature>\n\nReal thought')])), 'Real thought')
  assert.equal(turnReasoning([], step(1, [think('<signature>abc123</signature>\r\n\r\nReal thought')])), 'Real thought')
  // A stream that has only reached inside the tag shows nothing yet.
  assert.equal(turnReasoning([], step(1, [think('<sign')])), '')
  assert.equal(turnReasoning([], step(1, [think('<signature>abc123')])), '')
  // Text that only looks like it stays untouched.
  assert.equal(turnReasoning([], step(1, [think('A <signature> mention')])), 'A <signature> mention')
})

test('a step outside the loaded Turn list shows only its own reasoning', () => {
  const current = step(1, [think(' A ')])
  assert.equal(turnReasoning([], current), 'A')
})

test('a reply opens on its first text or on its reasoning row, whichever comes first', () => {
  const opener = steps => steps.findIndex(current => opensReply(steps, current))
  // A word before the tools opens the reply, ahead of the reasoning on the last step.
  assert.equal(opener([step(1, [{ kind: 'text', text: 'Looking' }, tool]), step(2, [think('B'), tool]), step(3, [think('C'), { kind: 'text', text: 'Done' }])]), 0)
  // Reasoning that shows before any text opens it.
  assert.equal(opener([step(1, [think('B'), tool]), step(2, [tool]), step(3, [{ kind: 'text', text: 'Done' }])]), 0)
  // Tools alone open nothing; the step that answers does.
  assert.equal(opener([step(1, [tool]), step(2, [tool]), step(3, [{ kind: 'text', text: 'Done' }])]), 2)
  assert.equal(opener([step(1, [tool])]), -1)
})

test("with the reasoning hidden, only a step's own text opens the reply", () => {
  const opener = steps => steps.findIndex(current => opensReply(steps, current, false))
  // A reasoning-only first step no longer opens it: the step that answers does.
  assert.equal(opener([step(1, [think('B'), tool]), step(2, [tool]), step(3, [{ kind: 'text', text: 'Done' }])]), 2)
  assert.equal(opener([step(1, [{ kind: 'text', text: 'Looking' }, tool]), step(2, [think('B'), tool]), step(3, [think('C'), { kind: 'text', text: 'Done' }])]), 0)
  assert.equal(opener([step(1, [think('B'), tool])]), -1)
})

// A local agent's own tool calls ride its reasoning as lines starting with "▸ ".
// They leave the reasoning text and collect into one aggregated activity row per Turn.
test('activity lines leave the reasoning text and collect once per Turn, on its last active step', () => {
  const act = (n, lines) => step(n, [think(lines.join('\n')), tool])
  // Lines ride among thinking prose: the prose keeps the reasoning row, the lines leave it.
  assert.equal(turnReasoning([], step(1, [think('Looking\n▸ read `a.js`\nDone thinking')])), 'Looking\nDone thinking')
  const steps = [act(1, ['▸ read `a.js`', '▸ grep x']), act(2, []), act(3, ['▸ edit `b.js`'])]
  // Only the last step with activity carries the row, with every step's lines in order.
  assert.deepEqual(steps.map(current => turnActivity(steps, current)), [[], [], ['read `a.js`', 'grep x', 'edit `b.js`']])
  // A Turn whose only activity came first keeps the row there.
  const early = [act(1, ['▸ read `a.js`']), act(2, []), act(3, [])]
  assert.deepEqual(early.map(current => turnActivity(early, current)), [['read `a.js`'], [], []])
  // A step outside the loaded list shows only its own lines.
  const lone = step(4, [think('▸ edit `c.js`')])
  assert.deepEqual(turnActivity([], lone), ['edit `c.js`'])
  assert.deepEqual(turnActivity([], step(5, [think('plain thought')])), [])
})

test('a step that aggregates the Turn\'s activity opens the reply while thinking shows', () => {
  const act = lines => [think(lines.join('\n')), tool]
  // Tools and activity alone open nothing without reasoning; the row's step opens it with reasoning.
  const steps = [step(1, act(['▸ read `a.js`'])), step(2, [tool]), step(3, [{ kind: 'text', text: 'Done' }])]
  assert.equal(steps.findIndex(current => opensReply(steps, current)), 0)
  assert.equal(steps.findIndex(current => opensReply(steps, current, false)), 2)
  // Activity on the answering step keeps that step the opener.
  const late = [step(1, [tool]), step(2, act(['▸ edit `b.js`']).concat([{ kind: 'text', text: 'Done' }]))]
  assert.equal(late.findIndex(current => opensReply(late, current)), 1)
})

test('the live activity is the trailing action line of a still-running reasoning tail', () => {
  const running = blocks => ({ turn: 1, step: 1, status: 'running', blocks })
  // Only the last line of the trailing reasoning block counts, without the "▸ " mark.
  assert.equal(stepLiveActivity(running([think('thought\n▸ search_tool(query: dsbot)')])), 'search_tool(query: dsbot)')
  // Ignored legacy markers are skipped rather than hiding a real preceding command.
  assert.equal(stepLiveActivity(running([think('▸ /bin/zsh -lc pwd\n▸ userMessage')])), 'pwd')
  // Thought prose after the action, a tool call or reply text all end the live note.
  assert.equal(stepLiveActivity(running([think('▸ read `a.js`\nthinking again')])), undefined)
  assert.equal(stepLiveActivity(running([think('▸ read `a.js`'), tool])), undefined)
  assert.equal(stepLiveActivity(running([think('▸ read `a.js`'), { kind: 'text', text: 'answering' }])), undefined)
  // Empty text and reasoning blocks are skipped on the way down.
  assert.equal(stepLiveActivity(running([think('▸ read `a.js`'), { kind: 'text', text: '' }, think('')])), 'read `a.js`')
  // No reasoning at all, or a missing step, reports nothing.
  assert.equal(stepLiveActivity(running([tool])), undefined)
  assert.equal(stepLiveActivity(undefined), undefined)
})

async function loadCellsBundle() {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL('../src/client/cells.js', import.meta.url))],
    bundle: true, format: 'cjs', platform: 'node', write: false,
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const seenMentions = []
  const effects = []
  const fetches = []
  const memoComparators = new Map()
  const hookStore = new Map()
  let activeInstance = null
  let hookCursor = 0
  const mod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod, exports: mod.exports, Intl, Date, TextEncoder, queueMicrotask, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
    window: { addEventListener() {}, removeEventListener() {} },
    fetch: (url, opts) => {
      fetches.push({ url, opts })
      return Promise.resolve({ ok: true, json: async () => ({ ms: 1200 }) })
    },
    require: (name) => {
      const platform = {
        react: {
          Fragment: 'fragment',
          memo: (fn, compare) => { if (typeof compare === 'function') memoComparators.set(fn.name, compare); return fn },
          createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
          useContext: ctx => ctx.value,
          useCallback: fn => fn,
          useId: () => 'dv-id',
          useSyncExternalStore: (_, getSnapshot) => getSnapshot(),
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
          useState: (initial) => {
            if (!activeInstance) return [typeof initial === 'function' ? initial() : initial, () => {}]
            const idx = hookCursor++
            const slots = activeInstance.slots
            if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
            const set = (next) => {
              slots[idx] = typeof next === 'function' ? next(slots[idx]) : next
            }
            return [slots[idx], set]
          },
          useRef: (current) => {
            if (!activeInstance) return { current }
            const idx = hookCursor++
            const slots = activeInstance.slots
            if (!(idx in slots)) slots[idx] = { current }
            return slots[idx]
          },
          useLayoutEffect() {},
          useEffect: (fn) => { effects.push(fn) },
          useMemo: make => make(),
        },
        'react-dom': { createPortal: node => node },
        '@deepseek-ai/dsh-client-ui-primitives': {
          CellEmpty: () => null,
          MarkdownText: ({ text, fileMentions }) => { seenMentions.push({ text, fileMentions }); return text },
        },
      }
      if (!(name in platform)) throw new Error(`no platform module ${name}`)
      return platform[name]
    },
  })
  const render = (node, path = 'root') => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map((child, idx) => render(child, `${path}.${idx}`))
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name ?? 'fn'}:${node.props?.key ?? ''}`
      let inst = hookStore.get(key)
      if (!inst) { inst = { slots: [] }; hookStore.set(key, inst) }
      const prevInst = activeInstance
      const prevCursor = hookCursor
      activeInstance = inst
      hookCursor = 0
      let out
      try {
        out = node.type({ ...node.props, children: node.children })
      } finally {
        activeInstance = prevInst
        hookCursor = prevCursor
      }
      return render(out, key)
    }
    return { ...node, children: (node.children ?? []).map((child, idx) => render(child, `${path}.${idx}`)) }
  }
  const resetHooks = () => { hookStore.clear() }
  const textOf = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return (node.children ?? []).map(textOf).join('')
  }
  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) walk(child, pred, out); return out }
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) walk(child, pred, out)
    return out
  }
  const flushEffects = () => {
    const cleanups = effects.splice(0).map(fn => fn()).filter(fn => typeof fn === 'function')
    return () => { for (const cleanup of cleanups) cleanup() }
  }
  return { ...mod.exports, memoComparators, seenMentions, fetches, flushEffects, render, resetHooks, textOf, walk }
}

test('local agent CLI activity strips shell wrappers, drops non-activity tags, and renders chronologically in ActivityFold', async () => {
  assert.equal(cleanActivityLine('userMessage'), '')
  assert.equal(cleanActivityLine('/bin/zsh -lc pwd'), 'pwd')
  assert.equal(cleanActivityLine('/bin/zsh -lc "python3 -c \\"print(1)\\""'), 'python3 -c "print(1)"')

  const interleavedStep = step(0, [
    think('▸ userMessage\n'),
    { kind: 'text', text: 'I will inspect the files first.' },
    think('▸ /bin/zsh -lc pwd\n▸ /bin/zsh -lc "python3 -c \'print(1)\'"\n'),
    { kind: 'text', text: 'Here is the final report.' },
  ])
  assert.equal(hasInterleavedBlocks(interleavedStep), true)
  assert.deepEqual(stepActivity(interleavedStep), ['pwd', "python3 -c 'print(1)'"])
  assert.deepEqual(stepSegments(interleavedStep), [
    { kind: 'text', texts: ['I will inspect the files first.'] },
    { kind: 'process', activity: ['pwd', "python3 -c 'print(1)'"], thought: '', tailKind: 'activity' },
    { kind: 'text', texts: ['Here is the final report.'] },
  ])

  const { AssistantCell, ActivityFold, rowViews, memoComparators, seenMentions, fetches, flushEffects, render, textOf, walk } = await loadCellsBundle()
  const roster = { bots: [{ id: 'b1', name: 'Codex', color: 'blue' }], byId: { b1: { id: 'b1', name: 'Codex', color: 'blue' } }, roomsById: {}, exchangeTurns: {}, prefs: {} }
  const hook = val => sel => (typeof sel === 'function' ? sel(val) : val)

  const reasoningTree = render(AssistantCell({
    node: { key: 'i1', data: interleavedStep },
    groupPart: 'reasoning',
    sessionId: 'b1',
    useRoster: hook(roster),
    useUi: hook({}),
    useTurnSteps: () => [interleavedStep],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  flushEffects()()
  assert.equal(textOf(reasoningTree), '')
  // Interleaved reasoning part returns empty and skips the thinking duration RPC.
  assert.equal(fetches.length, 0)

  const resolver = { resolve: () => '/tmp/report.md' }
  const toggled = []
  const closedStep = { ...interleavedStep, finalNode: { seq: 12 } }
  const responseTree = render(AssistantCell({
    node: { key: 'i1', data: closedStep, location: { kind: 'step', turn: { status: 'closed' } } },
    groupPart: 'response',
    sessionId: 'b1',
    fileMentions: () => resolver,
    useTurnData: () => ({ closing: { finalNode: { seq: 12 } } }),
    useRoster: hook(roster),
    useUi: hook({ reactions: { 'b1:1:i1': { 0: ['👍'], 1: ['❤️'] } } }),
    useTurnSteps: () => [closedStep],
    useTurnContext: () => [],
    actions: { noteLive() {}, toggleReaction: (...args) => toggled.push(args) },
  }))
  flushEffects()()
  // Activity-only interleaved step (no thought prose) also skips the thinking duration RPC.
  assert.equal(fetches.length, 0)

  const fullText = textOf(responseTree)
  assert.equal(fullText.includes('userMessage'), false)
  assert.equal(fullText.includes('/bin/zsh -lc'), false)
  const idxIntro = fullText.indexOf('I will inspect the files first.')
  const idxCmd = fullText.indexOf('Ran 2 steps')
  const idxOutro = fullText.indexOf('Here is the final report.')
  assert.ok(idxIntro >= 0 && idxCmd > idxIntro && idxOutro > idxCmd, `expected chronological order, got: ${fullText}`)
  const folds = walk(responseTree, n => n.type === 'details' && String(n.props?.className ?? '').includes('bt-act-fold'))
  assert.equal(folds.length, 1)
  assert.equal(folds[0].props.open, false)

  // Saved reactions keep canonical identity (with legacy lookup) and sequential bubble indexes across segments.
  const reactButtons = walk(responseTree, n => n.type === 'button' && n.props?.className === 'bt-react')
  assert.deepEqual(reactButtons.map(b => textOf(b)), ['👍', '❤️'])
  reactButtons[0].props.onClick()
  reactButtons[1].props.onClick()
  assert.equal(toggled.length, 2)
  assert.equal(toggled[0][0], 'b1:msg:12')
  assert.equal(toggled[0][1], 0)
  assert.equal(toggled[0][2], '👍')
  assert.equal(toggled[1][0], 'b1:msg:12')
  assert.equal(toggled[1][1], 1)
  assert.equal(toggled[1][2], '❤️')

  // File mention resolver reaches earlier text segments too, not only the final segment.
  assert.equal(seenMentions.length, 2)
  assert.equal(seenMentions[0].fileMentions, resolver)
  assert.equal(seenMentions[1].fileMentions, resolver)

  // Bubbles memo comparator detects indexOffset shifts so reactions stay aligned.
  const sameBubbles = memoComparators.get('Bubbles')
  assert.equal(typeof sameBubbles, 'function')
  const baseProps = { texts: ['Hello'], selfId: 'b1', actions: {}, streaming: false, sessionId: 'b1', msgKey: 'b1:msg:12', roster }
  assert.equal(sameBubbles({ ...baseProps, indexOffset: 0 }, { ...baseProps, indexOffset: 0 }), true)
  assert.equal(sameBubbles({ ...baseProps, indexOffset: 0 }, { ...baseProps, indexOffset: 1 }), false)

  // Legacy absolute-path shell wrappers unwrap once while host-unwrapped nested `sh -c` stays intact.
  assert.equal(cleanActivityLine('/bin/zsh -lc \'sh -c "echo hi"\''), 'sh -c "echo hi"')
  assert.equal(cleanActivityLine('sh -c "echo hi"'), 'sh -c "echo hi"')
  const legacyNestedStep = step(0, [{ kind: 'text', text: 'Run' }, think('▸ /bin/zsh -lc \'sh -c "echo hi"\'\n'), { kind: 'text', text: 'Done' }])
  const hostNestedStep = step(0, [{ kind: 'text', text: 'Run' }, think('▸ sh -c "echo hi"\n'), { kind: 'text', text: 'Done' }])
  assert.deepEqual(stepActivity(legacyNestedStep), ['sh -c "echo hi"'])
  assert.deepEqual(stepActivity(hostNestedStep), ['sh -c "echo hi"'])
  const legacyNestedTree = render(AssistantCell({
    node: { key: 'nested-legacy', data: legacyNestedStep },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook(roster),
    useUi: hook({}),
    useTurnSteps: () => [legacyNestedStep],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  const hostNestedTree = render(AssistantCell({
    node: { key: 'nested-host', data: hostNestedStep },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook(roster),
    useUi: hook({}),
    useTurnSteps: () => [hostNestedStep],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  assert.equal(textOf(legacyNestedTree).includes('sh -c "echo hi"'), true)
  assert.equal(textOf(hostNestedTree).includes('sh -c "echo hi"'), true)
  const nestedFold = render(ActivityFold({ lines: ['sh -c "echo hi"'], live: false, viewKey: 'nested:1' }))
  assert.equal(textOf(nestedFold).includes('sh -c "echo hi"'), true)

  // ActivityFold bounds persisted toggle state via rowViews LRU.
  rowViews.clear()
  for (let i = 0; i < 205; i += 1) {
    const fold = render(ActivityFold({ lines: ['pwd'], live: false, viewKey: `lru:${i}` }))
    fold.props.onToggle({ currentTarget: { open: true } })
  }
  assert.equal(rowViews.size, 200)
  assert.equal(rowViews.has('lru:0'), false)
  assert.equal(rowViews.has('lru:204'), true)
})

test('running interleaved segment with preceding thought keeps ActivityFold live when thinking is hidden or activity is trailing', async () => {
  const { AssistantCell, render, textOf, walk } = await loadCellsBundle()
  const baseRoster = { bots: [{ id: 'b1', name: 'Codex', color: 'blue' }], byId: { b1: { id: 'b1', name: 'Codex', color: 'blue' } }, roomsById: {}, exchangeTurns: {} }
  const hook = val => sel => (typeof sel === 'function' ? sel(val) : val)

  const runningWithActivityTail = step(0, [
    { kind: 'text', text: 'Checking tests...' },
    think('Inspecting test runner\n▸ npm test\n'),
  ], 'running')
  assert.deepEqual(stepSegments(runningWithActivityTail), [
    { kind: 'text', texts: ['Checking tests...'] },
    { kind: 'process', activity: ['npm test'], thought: 'Inspecting test runner', tailKind: 'activity' },
  ])

  // Show thinking off (default): ActivityFold shows Running command · npm test instead of Ran 1 step.
  const hiddenThinkTree = render(AssistantCell({
    node: { key: 'r1', data: runningWithActivityTail },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: false } }),
    useUi: hook({}),
    useTurnSteps: () => [runningWithActivityTail],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  const hiddenText = textOf(hiddenThinkTree)
  assert.equal(hiddenText.includes('Running command'), true, `expected Running command, got: ${hiddenText}`)
  assert.equal(hiddenText.includes('npm test'), true)
  assert.equal(hiddenText.includes('Ran 1 step'), false)

  // Show thinking on with trailing activity: ActivityFold is live and ThinkingRow is settled.
  const shownActivityTailTree = render(AssistantCell({
    node: { key: 'r2', data: runningWithActivityTail },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: true } }),
    useUi: hook({}),
    useTurnSteps: () => [runningWithActivityTail],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  const shownActivityText = textOf(shownActivityTailTree)
  assert.equal(shownActivityText.includes('Running command'), true)
  assert.equal(shownActivityText.includes('Thought it through'), true)

  // Show thinking on with trailing thought prose after command: ActivityFold settles and ThinkingRow is live.
  const runningWithThoughtTail = step(0, [
    { kind: 'text', text: 'Checking tests...' },
    think('▸ npm test\nReviewing failures now'),
  ], 'running')
  const shownThoughtTailTree = render(AssistantCell({
    node: { key: 'r3', data: runningWithThoughtTail },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: true } }),
    useUi: hook({}),
    useTurnSteps: () => [runningWithThoughtTail],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  const shownThoughtText = textOf(shownThoughtTailTree)
  assert.equal(shownThoughtText.includes('Ran 1 step'), true)
  assert.equal(shownThoughtText.includes('Thinking'), true)

  // Trailing DSML-only text segment strips to empty: earlier real bubble keeps timestamp.
  const dsmlTailStep = {
    ...step(0, [
      { kind: 'text', text: 'Working on it.' },
      think('▸ npm test'),
      { kind: 'text', text: '</DSML invoke>' },
    ]),
    time: 1_700_000_000_000,
  }
  const dsmlTree = render(AssistantCell({
    node: { key: 'd1', data: dsmlTailStep },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: false } }),
    useUi: hook({}),
    useTurnSteps: () => [dsmlTailStep],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  const timeNodes = walk(dsmlTree, n => n.props?.className === 'bt-utime')
  assert.equal(timeNodes.length, 1)

  // All-empty stripped text with hidden thought-only process renders CellEmpty instead of a bare SpeakerHead.
  const emptyInterleavedStep = {
    ...step(0, [
      { kind: 'text', text: '</DSML calls>' },
      think('Hidden internal thought'),
    ]),
    time: 1_700_000_000_000,
  }
  const emptyTree = render(AssistantCell({
    node: { key: 'e1', data: emptyInterleavedStep },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: false, layout: 'flat' } }),
    useUi: hook({}),
    useTurnSteps: () => [emptyInterleavedStep],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }))
  assert.equal(textOf(emptyTree), '')

  // Interleaved branch preserves newer Call & Return relay prefixes via shared helper.
  const relayContext = [
    { seq: 1, time: 100, source: { kind: 'bot', role: 'ask_back', senderSessionId: 'b2', senderName: 'Helper' } },
    { seq: 2, time: 101, source: { kind: 'bot', role: 'answer', senderSessionId: 'b2', senderName: 'Helper' } },
  ]
  const relayStep = { ...step(1, [{ kind: 'text', text: 'First' }, think('▸ pwd'), { kind: 'text', text: 'Second' }]), seq: 10, time: 200 }
  const relayTree = render(AssistantCell({
    node: { key: 'rel1', data: relayStep },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: {} }),
    useUi: hook({}),
    useTurnSteps: () => [relayStep],
    useTurnContext: () => relayContext,
    actions: { noteLive() {}, openExchange() {} },
  }))
  const relayText = textOf(relayTree)
  assert.equal(relayText.includes('Question from'), true)
  assert.equal(relayText.includes('Answer from'), true)
})

test('hasInterleavedBlocks ignores legacy Codex non-activity markers and preserves reasoning/activity runs', () => {
  const ignoredTail = step(1, [{ kind: 'text', text: 'Reply' }, think('▸ userMessage\n▸ contextCompaction\n')])
  assert.equal(hasInterleavedBlocks(ignoredTail), false)

  const s1 = step(1, [think('Before interleaved\n▸ read `a.js`'), tool])
  const s2 = step(2, [{ kind: 'text', text: 'Checking' }, think('Inline thought\n▸ pwd'), { kind: 'text', text: 'Mid' }])
  const s3 = step(3, [think('After interleaved\n▸ edit `b.js`'), { kind: 'text', text: 'Done' }])

  // Interleaved step at the end must not swallow earlier non-interleaved thoughts or activity.
  assert.deepEqual([s1, s2].map(cur => turnReasoning([s1, s2], cur)), ['Before interleaved', ''])
  assert.deepEqual([s1, s2].map(cur => turnActivity([s1, s2], cur)), [['read `a.js`'], []])
  assert.equal(opensReply([s1, s2], s1, true), true)

  // Non-interleaved step after an interleaved step must not repeat the inline thought or activity.
  assert.deepEqual([s2, s3].map(cur => turnReasoning([s2, s3], cur)), ['', 'After interleaved'])
  assert.deepEqual([s2, s3].map(cur => turnActivity([s2, s3], cur)), [[], ['edit `b.js`']])

  // Contiguous non-interleaved runs on both sides of an interleaved step stay separated in order.
  assert.deepEqual([s1, s2, s3].map(cur => turnReasoning([s1, s2, s3], cur)), ['Before interleaved', '', 'After interleaved'])
  assert.deepEqual([s1, s2, s3].map(cur => turnActivity([s1, s2, s3], cur)), [['read `a.js`'], [], ['edit `b.js`']])
  assert.deepEqual([s1, s2, s3].map(cur => isLastReasoningStep([s1, s2, s3], cur)), [false, false, true])
})

test('DSML-only text blocks are stripped before segmentation, live checks, interleaving, and flat reply opener', async () => {
  const { AssistantCell, ActivityFold, render, resetHooks, textOf, walk } = await loadCellsBundle()
  const baseRoster = { bots: [{ id: 'b1', name: 'Codex', color: 'blue' }], byId: { b1: { id: 'b1', name: 'Codex', color: 'blue' } }, roomsById: {}, exchangeTurns: {} }
  const hook = val => sel => (typeof sel === 'function' ? sel(val) : val)

  // Running interleaved step with trailing DSML-only text keeps ActivityFold live and stepLiveActivity active.
  const runningWithDsmlTail = step(1, [
    { kind: 'text', text: 'Working' },
    think('▸ pwd\n'),
    { kind: 'text', text: '</DSML invoke>' },
  ], 'running')
  assert.equal(stepLiveActivity(runningWithDsmlTail), 'pwd')
  assert.deepEqual(stepSegments(runningWithDsmlTail), [
    { kind: 'text', texts: ['Working'] },
    { kind: 'process', activity: ['pwd'], thought: '', tailKind: 'activity' },
  ])
  const liveTree = render(AssistantCell({
    node: { key: 'dsml-live', data: runningWithDsmlTail },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: false } }),
    useUi: hook({}),
    useTurnSteps: () => [runningWithDsmlTail],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }), 'dsml-stream')
  assert.equal(textOf(liveTree).includes('Running command'), true)
  assert.equal(textOf(liveTree).includes('Ran 1 step'), false)

  // Settling the same streamed step transitions the fold to past tense on re-render.
  const settledWithDsmlTail = { ...runningWithDsmlTail, status: 'settled' }
  const settledTree = render(AssistantCell({
    node: { key: 'dsml-live', data: settledWithDsmlTail },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: false } }),
    useUi: hook({}),
    useTurnSteps: () => [settledWithDsmlTail],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }), 'dsml-stream')
  assert.equal(textOf(settledTree).includes('Ran 1 step'), true)

  // Toggling ActivityFold updates state, hides the collapsed tail preview, and persists across remount.
  const foldNode = render({ type: ActivityFold, props: { lines: ['pwd', 'npm test'], live: false, viewKey: 'toggle:1' }, children: [] }, 'fold-a')
  assert.equal(foldNode.props.open, false)
  assert.equal(textOf(foldNode).includes('· npm test'), true)
  foldNode.props.onToggle({ currentTarget: { open: true } })
  const reopenedNode = render({ type: ActivityFold, props: { lines: ['pwd', 'npm test'], live: false, viewKey: 'toggle:1' }, children: [] }, 'fold-a')
  assert.equal(reopenedNode.props.open, true)
  assert.equal(walk(reopenedNode, n => n.props?.className === 'bt-act-sum-tail').length, 0)
  resetHooks()
  const remountedNode = render({ type: ActivityFold, props: { lines: ['pwd', 'npm test'], live: false, viewKey: 'toggle:1' }, children: [] }, 'fold-b')
  assert.equal(remountedNode.props.open, true)

  // DSML-only text before reasoning is not interleaved, does not split reasoningRun, and does not steal flat SpeakerHead.
  const dsmlOnlyStep = step(1, [{ kind: 'text', text: '</DSML calls>' }, think('First thought')])
  const realReplyStep = step(2, [think('Second thought'), { kind: 'text', text: 'Real answer' }])
  assert.equal(hasInterleavedBlocks(dsmlOnlyStep), false)
  assert.deepEqual([dsmlOnlyStep, realReplyStep].map(cur => turnReasoning([dsmlOnlyStep, realReplyStep], cur)), ['', 'First thought\n\nSecond thought'])
  assert.equal(opensReply([dsmlOnlyStep, realReplyStep], dsmlOnlyStep, false), false)
  assert.equal(opensReply([dsmlOnlyStep, realReplyStep], realReplyStep, false), true)
  const flatReplyTree = render(AssistantCell({
    node: { key: 'flat-2', data: realReplyStep },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook({ ...baseRoster, prefs: { thinking: false, layout: 'flat' } }),
    useUi: hook({}),
    useTurnSteps: () => [dsmlOnlyStep, realReplyStep],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }), 'flat-opener')
  assert.equal(walk(flatReplyTree, n => n.props?.className === 'bt-group-name').length, 1)
})

test('scoped thinkingStep keeps earlier non-interleaved rows settled while a later run streams, and only the last reasoning step fetches Turn ms', async () => {
  const { AssistantCell, fetches, flushEffects, render, textOf, walk } = await loadCellsBundle()
  const roster = { bots: [{ id: 'b1', name: 'Codex', color: 'blue' }], byId: { b1: { id: 'b1', name: 'Codex', color: 'blue' } }, roomsById: {}, exchangeTurns: {}, prefs: { thinking: true } }
  const hook = val => sel => (typeof sel === 'function' ? sel(val) : val)

  const s1 = { ...step(1, [think('Earlier thought'), tool], 'settled'), time: 1000 }
  const s2 = { ...step(2, [{ kind: 'text', text: 'Mid' }, think('Inline thought\n▸ pwd')], 'settled'), time: 2000 }
  const s3Running = { ...step(3, [think('Latest thought')], 'running'), time: 3000 }
  const stepsRunning = [s1, s2, s3Running]

  assert.equal(thinkingStep(stepsRunning, s1), undefined)
  assert.equal(thinkingStep(stepsRunning, s3Running), s3Running)

  const s1Tree = render(AssistantCell({
    node: { key: 's1', data: s1 },
    groupPart: 'reasoning',
    sessionId: 'b1',
    useRoster: hook(roster),
    useUi: hook({}),
    useTurnSteps: () => stepsRunning,
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }), 's1-run')
  flushEffects()()
  // Earlier settled reasoning row stays settled and skips Turn-wide ms RPC.
  assert.equal(textOf(s1Tree).includes('Thought it through'), true)
  assert.equal(textOf(s1Tree).includes('Thinking'), false)
  assert.equal(fetches.length, 0)

  const s2Tree = render(AssistantCell({
    node: { key: 's2', data: s2 },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook(roster),
    useUi: hook({}),
    useTurnSteps: () => stepsRunning,
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }), 's2-run')
  flushEffects()()
  assert.equal(textOf(s2Tree).includes('Thought it through'), true)
  assert.equal(fetches.length, 0)

  const s3Tree = render(AssistantCell({
    node: { key: 's3', data: s3Running },
    groupPart: 'reasoning',
    sessionId: 'b1',
    useRoster: hook(roster),
    useUi: hook({}),
    useTurnSteps: () => stepsRunning,
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }), 's3-run')
  flushEffects()()
  assert.equal(textOf(s3Tree).includes('Thinking'), true)
  assert.equal(fetches.length, 1)

  // Live interleaved ThinkingRow also carries a ticking Elapsed clock when thought prose is trailing,
  // falling back to server turn start time via useWork when step.time is 0/missing.
  const liveInterleaved = { ...step(4, [{ kind: 'text', text: 'Checking' }, think('▸ pwd\nAnalyzing output')], 'running'), time: 0 }
  const liveInterleavedTree = render(AssistantCell({
    node: { key: 's4', data: liveInterleaved },
    groupPart: 'response',
    sessionId: 'b1',
    useRoster: hook(roster),
    useUi: hook({}),
    useWork: hook({ turns: { b1: 4000 } }),
    useTurnSteps: () => [liveInterleaved],
    useTurnContext: () => [],
    actions: { noteLive() {} },
  }), 's4-run')
  flushEffects()()
  assert.equal(walk(liveInterleavedTree, n => n.props?.className === 'bt-think-time').length, 1)
})
