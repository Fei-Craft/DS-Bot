import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { canCallEndpoint } from '../../../../ds-bot/src/shared/browser-endpoints.js'

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8')

let hooks: ReturnType<typeof registerHooks> | undefined
let QuestionBodyFn: any

before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        specifier === 'react' ||
        specifier === 'react/jsx-runtime' ||
        specifier === 'react-native' ||
        specifier === 'expo-haptics' ||
        specifier === '../../ui/DeepViewCard.tsx' ||
        specifier === '../../ui/i18n.ts' ||
        specifier === '../../ui/tokens.ts' ||
        specifier === './draft-state.ts' ||
        specifier === './sensitive-wipe.ts' ||
        specifier === './view.tsx' ||
        specifier === '../../../../ds-bot/src/shared/browser-endpoints.js'
      ) {
        return { url: `mock-q:${specifier}`, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && url.endsWith('.tsx')) {
        const raw = readFileSync(fileURLToPath(url), 'utf8')
        const out = ts.transpileModule(raw, {
          fileName: fileURLToPath(url),
          compilerOptions: {
            jsx: ts.JsxEmit.ReactJSX,
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
          },
        })
        return { format: 'module', shortCircuit: true, source: out.outputText }
      }
      if (url === 'mock-q:react') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const useState = (...a) => globalThis.__qHooks.useState(...a)
            export const useRef = (...a) => globalThis.__qHooks.useRef(...a)
            export const useEffect = () => {}
          `,
        }
      }
      if (url === 'mock-q:react/jsx-runtime') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const el = (type, props) => ({ type, props })
            export const jsx = el
            export const jsxs = el
            export const Fragment = 'Fragment'
          `,
        }
      }
      if (url === 'mock-q:react-native') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const Platform = { get OS() { return globalThis.__qHooks.platform } }
            export const Pressable = 'Pressable'
            export const Text = 'Text'
            export const TextInput = 'TextInput'
            export const View = 'View'
            export const StyleSheet = { create: (s) => s, hairlineWidth: 1 }
          `,
        }
      }
      if (url === 'mock-q:expo-haptics') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const NotificationFeedbackType = { Success: 'success', Warning: 'warning' }
            export const notificationAsync = async () => {}
            export const selectionAsync = async () => {}
          `,
        }
      }
      if (url === 'mock-q:../../ui/DeepViewCard.tsx') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const DeepViewBadge = 'DeepViewBadge'
            export const DeepViewButton = 'DeepViewButton'
            export const DeepViewCard = 'DeepViewCard'
            export const DeepViewMetaChip = 'DeepViewMetaChip'
          `,
        }
      }
      if (url === 'mock-q:../../ui/i18n.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const t = (s) => s
            export const cardFailureReasonText = () => ''
          `,
        }
      }
      if (url === 'mock-q:../../ui/tokens.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const MONO = 'monospace'
            export const radius = { option: 8, input: 8, card: 12, pill: 99, item: 6, row: 10 }
            export const type = { small: {}, caption: {}, settingsRow: {}, rowPreview: {} }
          `,
        }
      }
      if (url === 'mock-q:./draft-state.ts') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            export const useDrafts = () => globalThis.__qHooks.drafts
            export const clearDrafts = (drafts, prefix) => {
              if (!drafts) return
              for (const k of [...drafts.keys()]) {
                if (k === prefix || k.startsWith(prefix + '/')) drafts.delete(k)
              }
            }
            export const usePersistentState = (_key, init) => globalThis.__qHooks.useState(init)
          `,
        }
      }
      if (url === 'mock-q:./sensitive-wipe.ts') {
        return { format: 'module', shortCircuit: true, source: `export const useSensitiveWipe = () => {}` }
      }
      if (url === 'mock-q:./view.tsx') {
        return { format: 'module', shortCircuit: true, source: `export const ViewCard = 'ViewCard'` }
      }
      if (url === 'mock-q:../../../../ds-bot/src/shared/browser-endpoints.js') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export const canCallEndpoint = (...a) => globalThis.__qHooks.canCallEndpoint(...a)`,
        }
      }
      return nextLoad(url, context)
    },
  })
  ;(globalThis as any).__qHooks = {}
  const mod = await import('./pending-cards.tsx')
  QuestionBodyFn = mod.QuestionBody
})

after(() => {
  hooks?.deregister()
  delete (globalThis as any).__qHooks
})

const palette = {
  ink: '#000',
  ink2: '#444',
  ink3: '#888',
  line: '#ddd',
  hover: '#eee',
  accent: '#06f',
  accentInk: '#fff',
  danger: '#d00',
}

function findNodes(node: any, pred: (n: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children !== undefined) findNodes(node.props.children, pred, out)
  return out
}

function mountQuestion(options: {
  question: { id: string; question: string; options?: { label: string }[]; multiSelect?: boolean }
  sessionId: string
  call: (endpoint: string, payload?: unknown) => Promise<unknown>
  platform?: string
  canCall?: (endpoint: string, os?: string) => boolean
  drafts?: Map<string, unknown>
}) {
  const states: any[] = []
  const refs: { current: any }[] = []
  const drafts = options.drafts ?? new Map<string, unknown>()
  ;(globalThis as any).__qHooks = {
    platform: options.platform ?? 'ios',
    drafts,
    canCallEndpoint: options.canCall ?? canCallEndpoint,
    useState(init: unknown) {
      const idx = stateCursor++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const set = (next: unknown) => {
        states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
      }
      return [states[idx], set]
    },
    useRef(init: unknown) {
      const idx = refCursor++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]
    },
  }
  let stateCursor = 0
  let refCursor = 0
  const render = () => {
    stateCursor = 0
    refCursor = 0
    return QuestionBodyFn({
      question: options.question,
      sessionId: options.sessionId,
      call: options.call,
      p: palette,
    })
  }
  return { render, drafts }
}

test('QuestionBody dismiss calls dismiss-question, clears drafts, guards double-tap, and reports inline errors', async () => {
  const calls: { endpoint: string; payload: unknown }[] = []
  let release: (() => void) | undefined
  const drafts = new Map<string, unknown>([
    ['question:s1:q1/custom', 'draft text'],
    ['question:s1:q1/picked', new Set(['A'])],
    ['question:s2:q2/custom', 'keep other session'],
  ])
  const mounted = mountQuestion({
    question: { id: 'q1', question: 'Continue?', options: [{ label: 'Yes' }, { label: 'No' }] },
    sessionId: 's1',
    drafts,
    call: async (endpoint, payload) => {
      calls.push({ endpoint, payload })
      await new Promise<void>(resolve => { release = resolve })
    },
  })

  const tree = mounted.render()
  const dismissBtn = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  assert.ok(dismissBtn, 'Dismiss button renders when dismiss-question is allowed')

  // Tapping twice while in flight only fires one RPC (busyRef guard).
  dismissBtn.props.onPress()
  dismissBtn.props.onPress()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { endpoint: 'dismiss-question', payload: { sessionId: 's1' } })

  release!()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual([...drafts.keys()], ['question:s2:q2/custom'], 'dismissing clears only this question drafts')

  // Failure surfaces inline alert error and resets busyRef so user can retry.
  const failing = mountQuestion({
    question: { id: 'q2', question: 'Pick one', multiSelect: true, options: [{ label: 'A' }] },
    sessionId: 's2',
    call: async () => { throw new Error('Host unreachable') },
  })
  const failTree = failing.render()
  const failDismiss = findNodes(failTree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')[0]
  assert.ok(failDismiss)
  failDismiss.props.onPress()
  await new Promise(resolve => setTimeout(resolve, 10))
  const afterFail = failing.render()
  const alert = findNodes(afterFail, n => n.type === 'Text' && n.props?.accessibilityRole === 'alert')[0]
  assert.equal(alert?.props?.children, 'Host unreachable')
})

test('QuestionBody hides Dismiss when canCallEndpoint("dismiss-question", Platform.OS) is false', () => {
  const mounted = mountQuestion({
    question: { id: 'q1', question: 'Continue?', options: [{ label: 'Yes' }] },
    sessionId: 's1',
    call: async () => {},
    canCall: (endpoint) => endpoint !== 'dismiss-question',
  })
  const tree = mounted.render()
  const dismissButtons = findNodes(tree, n => n.type === 'DeepViewButton' && n.props?.label === 'Dismiss')
  assert.equal(dismissButtons.length, 0)
})

test('NeedsYou, ShellB, and ApprovalBody preserve inbox dismiss, browser jump, and remote approval guardrails', () => {
  const needsYou = read('../NeedsYou.tsx')
  const shellB = read('../../nav/ShellB.tsx')
  const pendingCards = read('./pending-cards.tsx')

  // Requirement 1 & 2: blocked Dismiss + fix section Dismiss all gated by canCallEndpoint and guarded by busy refs.
  assert.match(needsYou, /canCallEndpoint\('dismiss-blocked', Platform\.OS\)/)
  assert.match(needsYou, /call\('dismiss-blocked', dismissPayload\)/)
  assert.match(needsYou, /call\('dismiss-blocked', \{ items: payloadItems \}\)/)
  assert.match(needsYou, /dismissible\.length >= 2 && canDismissBlocked/)
  assert.match(needsYou, /dismissingAllRef\.current/)
  assert.match(needsYou, /dismissAllError/)

  // Requirement 4: ShellB wires onViewBrowser -> BotBrowser and NeedsYou passes onView to HandoffBody.
  assert.match(shellB, /onViewBrowser=\{bot => navigation\.navigate\('BotBrowser', \{ bot \}\)\}/)
  assert.match(needsYou, /onView=\{onViewBrowser !== undefined \? \(\) => onViewBrowser\(bot\) : undefined\}/)

  // Requirement 6: goal and model rows remain on the default Open in chat fallback.
  assert.doesNotMatch(needsYou, /case 'goal':/)
  assert.doesNotMatch(needsYou, /case 'model':/)

  // Guardrail: ApprovalBody must never offer Always allow on mobile.
  const approvalBody = pendingCards.slice(
    pendingCards.indexOf('export function ApprovalBody'),
    pendingCards.indexOf('export function ComputerAskBody'),
  )
  assert.doesNotMatch(approvalBody, /Always allow|choice:\s*'always'|answer\('always'\)/)
  assert.match(approvalBody, /label=\{t\('Reject'\)\}/)
  assert.match(approvalBody, /label=\{t\('Allow once'\)\}/)
})
