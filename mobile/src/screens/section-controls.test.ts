import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import type { TeamState } from '../connection.ts'
import * as sections from '../team/sections.ts'

type Element = { type: string; props: Record<string, any> }
const source = ts.transpileModule(readFileSync(new URL('./section-controls.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText

function screen() {
  const team: TeamState = {
    revision: 1, bots: [{ id: 'bot', name: 'Worker' }],
    sections: [{ id: 'a', name: 'First' }, { id: 'b', name: 'Second' }],
  }
  const ctx = { team, online: true, computer: { hostDeviceId: 'one' }, call: async () => { throw new Error('write failed') } }
  const slots: any[] = []
  const effects: (() => void)[] = []
  let cursor = 0
  let dirty = false
  const jsx = (type: string, props: Element['props']) => ({ type, props })
  const modules: Record<string, unknown> = {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    react: {
      useCallback: (fn: unknown) => {
        const i = cursor++
        return slots[i] ?? (slots[i] = fn)
      },
      useRef: (initial: unknown) => {
        const i = cursor++
        return slots[i] ?? (slots[i] = { current: initial })
      },
      useState: (initial: unknown) => {
        const i = cursor++
        if (!(i in slots)) slots[i] = initial
        return [slots[i], (value: any) => {
          const next = typeof value === 'function' ? value(slots[i]) : value
          if (!Object.is(next, slots[i])) { slots[i] = next; dirty = true }
        }]
      },
      useLayoutEffect: (setup: () => (() => void) | void, deps: unknown[]) => {
        const i = cursor++
        const previous = slots[i]
        if (previous && deps.every((dep, j) => Object.is(dep, previous.deps[j]))) return
        effects.push(() => { previous?.cleanup?.(); slots[i] = { deps, cleanup: setup() } })
      },
    },
    'react-native': { Platform: { OS: 'android' }, StyleSheet: { create: (styles: unknown) => styles }, ScrollView: 'ScrollView' },
    '../../../ds-bot/src/shared/browser-endpoints.js': { canCallEndpoint: () => true },
    '../team/context.tsx': { useTeam: () => ctx },
    '../team/sections.ts': sections,
    '../ui/bottom-sheet.tsx': { BottomSheet: 'BottomSheet', SheetRow: 'SheetRow' },
    '../ui/form.tsx': { Button: 'Button', ButtonRow: 'ButtonRow', ErrorNote: 'ErrorNote', Row: 'Row' },
    '../ui/i18n.ts': { t: (value: string) => value },
    '../ui/tokens.ts': { useTheme: () => ({ p: {} }), type: {} },
  }
  const exports: Record<string, any> = {}
  runInNewContext(source, { exports, require: (name: string) => modules[name] ?? {} })
  const render = (name: string, props: unknown) => {
    let tree
    do {
      cursor = 0
      dirty = false
      tree = exports[name](props)
      for (const effect of effects.splice(0)) effect()
    } while (dirty)
    return tree
  }
  return { ctx, render, exports }
}

function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as Element
  return [element, ...elements(element.props.children)]
}

const control = (tree: unknown, label: string) => {
  const element = elements(tree).find(({ props }) => props.label === label)
  assert.ok(element, label)
  return element.props
}

test('SectionMenu discards a failed membership draft when the target changes', async () => {
  const { render } = screen()
  const onClose = () => assert.fail('failed writes must leave the current sheet open')
  const menu = (id: string) => render('SectionMenu', { id, onClose })
  control(menu('a'), 'Manage members').onPress()
  control(menu('a'), 'Worker').onPress()
  assert.equal(control(menu('a'), 'Save').disabled, false)
  control(menu('a'), 'Save').onPress()
  await setImmediate()
  assert.match(elements(menu('a')).find(({ type }) => type === 'ErrorNote')?.props.text, /write failed/)
  assert.equal(menu('b').props.title, 'Second')
  assert.equal(elements(menu('b')).find(({ type }) => type === 'ErrorNote')?.props.text, null)
  control(menu('b'), 'Manage members').onPress()
  assert.equal(control(menu('b'), 'Worker').checked, false)
  assert.equal(control(menu('b'), 'Save').disabled, true)
})

test('SectionMenu closes a deleted target or disconnected confirmation and stays closed after recovery', () => {
  for (const reason of ['deleted', 'offline', 'readOnly']) {
    const { ctx, render } = screen()
    let id: string | null = 'a'
    const onClose = () => { id = null }
    const menu = () => render('SectionMenu', { id, onClose })
    control(menu(), 'Ungroup section').onPress()
    assert.equal(menu().props.title, 'Ungroup section')
    const original = ctx.team
    if (reason === 'deleted') ctx.team = { ...original, sections: original.sections?.slice(1) }
    if (reason === 'offline') ctx.online = false
    if (reason === 'readOnly') ctx.team = { ...original, readOnly: 'Read only' }
    assert.equal(menu().props.visible, false)
    assert.equal(id, null)
    ctx.team = original
    ctx.online = true
    assert.equal(menu().props.visible, false)
    id = 'b'
    assert.equal(menu().props.title, 'Second')
  }
})

test('SectionSetting forgets an open picker when settings lock or the target changes', () => {
  const { ctx, render, exports } = screen()
  const setting = (disabled = false, id = 'bot') => render('SectionSetting', { id, disabled })
  const picker = (tree: unknown) => elements(tree).find(({ type }) => type === exports.SectionPicker)?.props.id
  control(setting(), 'Section').onPress()
  assert.equal(picker(setting()), 'bot')
  assert.equal(picker(setting(true)), null)
  assert.equal(picker(setting()), null)
  control(setting(), 'Section').onPress()
  ctx.team.bots.push({ id: 'other', name: 'Other' })
  assert.equal(picker(setting(false, 'other')), null)
})

test('SectionPicker clears its error on target change and closes when sections disappear', async () => {
  const { ctx, render } = screen()
  let id: string | null = 'bot'
  const onClose = () => { id = null }
  const picker = () => render('SectionPicker', { id, onClose })
  control(picker(), 'First').onPress()
  await setImmediate()
  assert.match(elements(picker()).find(({ type }) => type === 'ErrorNote')?.props.text, /write failed/)
  ctx.team.bots.push({ id: 'other', name: 'Other' })
  id = 'other'
  assert.equal(elements(picker()).find(({ type }) => type === 'ErrorNote')?.props.text, null)
  ctx.team = { ...ctx.team, sections: [] }
  assert.equal(picker().props.visible, false)
  assert.equal(id, null)
})

test('a fold write cannot report a stale error after host or editability changes', async () => {
  const { ctx, render } = screen()
  const write = (active = true) => render('useSectionWrite', active)
  const action = { type: 'fold', id: 'a', collapsed: true }
  await write().run(action)
  assert.match(write().error, /write failed/)
  assert.equal(write(false).error, null)
  let fail = () => {}
  ctx.call = () => new Promise<never>((_resolve, reject) => { fail = () => reject(new Error('old host')) })
  const pending = write().run(action)
  assert.equal(write().busy, true)
  ctx.computer = { hostDeviceId: 'two' }
  assert.equal(write().busy, false)
  fail()
  assert.equal(await pending, false)
  assert.equal(write().error, null)
})
