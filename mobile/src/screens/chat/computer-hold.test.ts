import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

type VNode = { type: string | ((props: Record<string, unknown>) => VNode); props: Record<string, unknown> }
const src = readFileSync(new URL('./pending-cards.tsx', import.meta.url), 'utf8')
const start = src.indexOf('export function ComputerHoldBody(')
const end = src.indexOf('\n// ---------------------------------------------------------------------------', start)
assert.ok(start !== -1 && end > start, 'ComputerHoldBody located in pending-cards.tsx')
const snippet = src.slice(start, end).replace('export function ComputerHoldBody', 'function ComputerHoldBody')
const js = ts.transpileModule(snippet, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React },
}).outputText

const createVNode = (type: string, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
  type,
  props: { ...(props ?? {}), ...(children.length > 0 ? { children } : {}) },
})
const collect = (node: unknown, pred: (n: VNode) => boolean, out: VNode[] = []): VNode[] => {
  if (Array.isArray(node)) { for (const item of node) collect(item, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  const vnode = node as VNode
  if (pred(vnode)) out.push(vnode)
  const children = vnode.props?.children
  if (children !== undefined) collect(children, pred, out)
  return out
}
const palette = { card: '#fff', line: '#ddd', ink: '#111', ink2: '#444', ink3: '#888', hover: '#eee', accent: '#06f', accentInk: '#fff', danger: '#e02135' }

const makeEnv = () => {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  let sc = 0
  let rc = 0
  const cards = runInNewContext(`(() => {\n${js}\nreturn { ComputerHoldBody };\n})()`, {
    React: { createElement: createVNode },
    Platform: { OS: 'android' },
    canCallEndpoint: () => true,
    DeepViewButton: 'DeepViewButton',
    View: 'View',
    Text: 'Text',
    styles: { answerRow: {} },
    type: { small: {} },
    t: (key: string) => key,
    useState(init: unknown) {
      const idx = sc++
      if (states.length <= idx) states.push(typeof init === 'function' ? (init as () => unknown)() : init)
      return [states[idx], (next: unknown) => {
        states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
      }]
    },
    useRef(init: unknown) {
      const idx = rc++
      if (refs.length <= idx) refs.push({ current: init })
      return refs[idx]
    },
  }) as { ComputerHoldBody: (props: Record<string, unknown>) => VNode }
  return { cards, resetCursors: () => { sc = 0; rc = 0 } }
}

test('ComputerHoldBody sends the card key with done and skip and ignores same-frame double taps', async () => {
  const calls: unknown[] = []
  let release: (() => void) | undefined
  const env = makeEnv()
  const tree = env.cards.ComputerHoldBody({
    botId: 'w1',
    hold: { callId: 'call-1', reason: 'login', note: 'sign in' },
    call: (endpoint: string, payload: unknown) => {
      calls.push([endpoint, payload])
      return new Promise<void>(resolve => { release = resolve })
    },
    p: palette,
  })
  const done = collect(tree, node => node.type === 'DeepViewButton' && node.props.label === "I'm done")[0]
  assert.ok(done, 'done button renders')
  ;(done.props.onPress as () => void)()
  ;(done.props.onPress as () => void)()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['computer-hold-answer', { botId: 'w1', callId: 'call-1', outcome: 'done' }]])
  release?.()
  await Promise.resolve()

  calls.length = 0
  const skipEnv = makeEnv()
  const skipTree = skipEnv.cards.ComputerHoldBody({
    botId: 'w1',
    hold: { callId: 'hold-2', reason: 'login' },
    call: (endpoint: string, payload: unknown) => { calls.push([endpoint, payload]); return Promise.resolve() },
    p: palette,
  })
  const skip = collect(skipTree, node => node.type === 'DeepViewButton' && node.props.label === 'Skip')[0]
  assert.ok(skip, 'skip button renders')
  ;(skip.props.onPress as () => void)()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['computer-hold-answer', { botId: 'w1', callId: 'hold-2', outcome: 'skip' }]])
})

test('ComputerHoldBody never answers without a card key', () => {
  const calls: unknown[] = []
  const env = makeEnv()
  const tree = env.cards.ComputerHoldBody({
    botId: 'w1',
    hold: { reason: 'login' },
    call: (endpoint: string, payload: unknown) => { calls.push([endpoint, payload]); return Promise.resolve() },
    p: palette,
  })
  for (const node of collect(tree, n => n.type === 'DeepViewButton')) {
    ;(node.props.onPress as () => void)()
  }
  assert.equal(calls.length, 0)
})
