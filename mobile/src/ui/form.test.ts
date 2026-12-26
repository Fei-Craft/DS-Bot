import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

type Node = { type: unknown; props: Record<string, any> }

const jsx = (type: unknown, props: Node['props']) => ({ type, props })
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null && 'props' in value
const toArray = (children: unknown): unknown[] => [children].flat(Infinity).filter(child => child !== null && child !== undefined && typeof child !== 'boolean')

const form: Record<string, any> = {}
runInNewContext(ts.transpileModule(readFileSync(new URL('./form.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText, {
  exports: form,
  require: (name: string) => ({
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    react: { Fragment: 'fragment', isValidElement: isNode, Children: { toArray }, useState: (value: unknown) => [value, () => {}], useEffect: () => {}, useRef: (value: unknown) => ({ current: value }) },
    'react-native': { StyleSheet: { create: (styles: unknown) => styles }, Platform: { OS: 'android' }, View: 'view', Text: 'text', Pressable: 'pressable' },
    'react-native-reanimated': { default: { View: 'animated-view' }, __esModule: true, useSharedValue: (value: unknown) => ({ value }), useAnimatedStyle: () => ({}), useReducedMotion: () => true, withSpring: (value: unknown) => value },
    './press.tsx': { Press: 'press' },
    './tokens.ts': { useTheme: () => ({ p: {}, dark: false }), type: {}, radius: {}, shadow: () => ({}) },
  } as Record<string, unknown>)[name] ?? {},
})

function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!isNode(value)) return []
  return [value, ...(typeof value.type === 'function' ? nodes((value.type as (props: unknown) => unknown)(value.props)) : nodes(value.props.children))]
}

test('a disabled button is disabled to the finger and to a screen reader', () => {
  const button = (props: object) => nodes(form.Button({ label: 'Save', onPress: () => {}, ...props })).find(node => node.type === 'pressable')!
  assert.equal(button({ disabled: true }).props.disabled, true)
  assert.equal(button({ disabled: true }).props.accessibilityState.disabled, true)
  assert.equal(button({ busy: true }).props.disabled, true, 'a busy button takes no second press')
  assert.ok(!button({}).props.disabled)
})

test('a switch line is one target that reports its state and flips it', () => {
  const picked: boolean[] = []
  const line = (on: boolean) => nodes(form.SwitchRow({ label: 'Private', on, onChange: (next: boolean) => picked.push(next) })).find(node => node.props.accessibilityRole === 'switch')!
  assert.equal(line(true).props.accessibilityState.checked, true)
  line(true).props.onPress()
  line(false).props.onPress()
  assert.deepEqual(picked, [false, true])
})

test('a section with nothing to show leaves no empty card', () => {
  assert.equal(form.Section({ label: 'Work', children: [null, false, undefined] }), null)
  assert.equal(form.Section({ label: 'Work', children: jsx('fragment', { children: [null] }) }), null)
  assert.ok(form.Section({ label: 'Work', children: [null, jsx('text', {})] }))
})

// Pages grew their own copy of a row, a switch and a button once, and drifted apart.
test('screens build their forms from this file, not from copies of it', () => {
  const dir = new URL('../screens/', import.meta.url)
  for (const file of readdirSync(dir).filter(name => name.endsWith('.tsx'))) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    for (const name of ['Page', 'Section', 'Row', 'SwitchRow', 'Segmented', 'InputRow', 'Button']) {
      assert.doesNotMatch(source, new RegExp(`function ${name}\\(`), `${file} defines its own ${name}`)
    }
  }
})
