import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

type Node = { type: unknown; props: Record<string, any> }
const jsx = (type: unknown, props: Node['props']): Node => ({ type, props })
const nodes = (value: unknown): Node[] => Array.isArray(value) ? value.flatMap(nodes)
  : typeof value === 'object' && value !== null && 'props' in value ? [value as Node, ...nodes((value as Node).props.children)] : []

test('two taps before the panel closes confirm once', () => {
  const host: Record<string, any> = {}
  let ask: (request: object) => void = () => {}
  let request: unknown = null
  const open = { current: null }
  runInNewContext(ts.transpileModule(readFileSync(new URL('./ConfirmHost.tsx', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, {
    exports: host,
    require: (name: string) => ({
      'react/jsx-runtime': { jsx, jsxs: jsx },
      react: { useEffect: (run: () => void) => run(), useRef: () => open, useState: () => [request, (next: unknown) => { request = next }] },
      'react-native': { StyleSheet: { create: (styles: unknown) => styles }, View: 'view', Text: 'text', ScrollView: 'scroll' },
      '../ui/bottom-sheet.tsx': { BottomSheet: 'sheet' },
      '../ui/form.tsx': { Button: 'button' },
      '../ui/i18n.ts': { t: (key: string) => key },
      '../ui/tokens.ts': { useTheme: () => ({ p: {} }), type: {} },
      './confirm-store.ts': { hostConfirm: (show: typeof ask) => { ask = show } },
    } as Record<string, unknown>)[name],
  })
  let runs = 0
  host.ConfirmHost()
  ask({ title: 'Delete?', action: 'Delete', message: 'All of it', onConfirm: () => { runs += 1 } })
  const danger = nodes(host.ConfirmHost()).find(node => node.type === 'button' && node.props.variant === 'danger')!
  danger.props.onPress()
  danger.props.onPress()
  assert.equal(runs, 1)
  assert.equal(request, null)
})
