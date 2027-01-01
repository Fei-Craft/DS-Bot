import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { fileMentionSource } from '../src/client/mention-source.js'

// Mount the real AssistantCell from cells.js, as the shadowed chat node does.
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/cells.js', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
function MarkdownText() { return null }
const effects = []
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, AbortController, fetch,
  require: (name) => {
    const platform = {
      react: {
        createContext: (initial) => {
          const ctx = { value: initial }
          ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
          return ctx
        },
        useContext: ctx => ctx.value,
        useCallback: fn => fn,
        useId: () => 'id',
        useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: initial => [initial, () => {}],
        useEffect: (run) => { effects.push(run) },
        useRef: current => ({ current }),
        useLayoutEffect: () => {},
        useMemo: make => make(),
        Fragment: 'fragment',
      },
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText },
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
})
const { AssistantCell } = module.exports

const expand = (node, names) => {
  if (Array.isArray(node)) return node.flatMap(child => expand(child, names))
  if (node === null || typeof node !== 'object') return node
  if (names.includes(node.type?.name)) return expand(node.type({ ...node.props, children: node.children }), names)
  return { ...node, children: node.children.map(child => expand(child, names)) }
}
const find = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => find(child, match))
  if (node === null || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...find(node.children, match)]
}
const markdownOf = props => find(expand(AssistantCell(props), ['Bubbles', 'Bubble']), node => node.type === MarkdownText)

const roster = { bots: [], byId: { b: { id: 'b', name: 'Writer' } }, roomsById: {}, exchangeTurns: {} }
const finished = { turn: 3, status: 'closed', end: { time: 2_000 } }

// Mirrors @deepseek-ai/dsh-client-ui-deliverables' chatFileMentions contract:
// producedFileMentions asks the node's getFileTriggerProps(path) for the file
// context-menu props and folds the result into `resolve(value)`.
function fileMentionsService(roomId, calls) {
  return {
    forClosing(owner, sessionId, getFileTriggerProps) {
      calls.forClosing.push({ owner, sessionId, getFileTriggerProps })
      return {
        resolve(value) {
          if (value !== 'brief.md') return undefined
          const path = 'brief.md'
          const contextMenuProps = getFileTriggerProps?.(path)
          return {
            open: () => owner.openFile?.(path),
            label: 'Preview brief.md',
            title: path,
            ...(contextMenuProps === undefined ? {} : { contextMenuProps }),
          }
        },
      }
    },
  }
}

function assistantProps({ useContextMenu, resolveFilePath, calls } = {}) {
  const opened = []
  const sessionId = 'bot-session'
  const service = fileMentionsService(undefined, calls)
  const ctx = { get: name => (name === 'chatFileMentions' ? service : undefined) }
  const props = {
    node: {
      key: 'n10',
      location: { kind: 'step', turn: finished },
      data: {
        turn: 3,
        step: 1,
        seq: 10,
        status: 'done',
        finalNode: { seq: 10 },
        blocks: [{ kind: 'text', text: 'The brief is in `/work/brief.md`.' }],
      },
    },
    sessionId,
    openFile: (path) => { opened.push(path) },
    fileMentions: fileMentionSource(ctx, sessionId),
    useTurnData: key => (key === 'turn-tail' ? { closing: { finalNode: { seq: 10 } } } : undefined),
    useRoster: select => select(roster),
    useUi: () => null,
    useTurnSteps: () => [],
    useTurnContext: () => [],
    actions: { noteLive() {} },
    ...(useContextMenu === undefined ? {} : { useContextMenu }),
    ...(resolveFilePath === undefined ? {} : { resolveFilePath }),
  }
  return { props, opened, calls }
}

test('AssistantCell passes file context-menu props through the real fileMentionSource resolver (#4041)', () => {
  const targets = []
  const calls = { forClosing: [] }
  const resolveFilePath = path => `/workspace/${path}`
  const getTriggerProps = (target) => {
    const descriptor = typeof target === 'function' ? target() : target
    targets.push(descriptor)
    return {
      'data-context-menu-kind': descriptor.kind,
      'data-context-menu-session': descriptor.value?.sessionId,
      'data-context-menu-path': descriptor.value?.path,
    }
  }
  const useContextMenu = () => ({ getTriggerProps })
  const { props, opened } = assistantProps({ useContextMenu, resolveFilePath, calls })
  const [markdown] = markdownOf(props)
  assert.ok(markdown?.props?.fileMentions, 'the closing reply must resolve changed or delivered files')

  const link = markdown.props.fileMentions.resolve('brief.md')
  assert.ok(link, 'the produced brief must resolve to a clickable file link')
  assert.equal(typeof link.open, 'function')
  link.open()
  assert.deepEqual(opened, ['brief.md'])
  assert.equal(link.label, 'Preview brief.md')
  assert.equal(link.title, 'brief.md')
  assert.equal(targets.length, 1, 'getTriggerProps must receive one file descriptor')
  assert.equal(targets[0].kind, 'file')
  assert.equal(targets[0].value.sessionId, 'bot-session')
  assert.equal(targets[0].value.path, '/workspace/brief.md', 'the descriptor path must be resolved to an absolute path')
  assert.deepEqual(link.contextMenuProps, {
    'data-context-menu-kind': 'file',
    'data-context-menu-session': 'bot-session',
    'data-context-menu-path': '/workspace/brief.md',
  }, 'the inline file link must carry the context-menu props generated by getTriggerProps')
  assert.equal(calls.forClosing.length, 1)
  assert.equal(calls.forClosing[0].sessionId, 'bot-session')
  assert.equal(typeof calls.forClosing[0].getFileTriggerProps, 'function')
})

test('AssistantCell keeps plain file links working when useContextMenu is absent (#4041)', () => {
  const calls = { forClosing: [] }
  const { props, opened } = assistantProps({ calls })
  const [markdown] = markdownOf(props)
  assert.ok(markdown?.props?.fileMentions)

  const link = markdown.props.fileMentions.resolve('brief.md')
  assert.ok(link)
  assert.equal(typeof link.open, 'function')
  link.open()
  assert.deepEqual(opened, ['brief.md'])
  assert.equal(link.label, 'Preview brief.md')
  assert.equal(link.title, 'brief.md')
  assert.equal('contextMenuProps' in link, false, 'without a context menu there are no menu props to attach')
})

test('AssistantCell falls back to the raw path when resolveFilePath is absent (#4041)', () => {
  const targets = []
  const calls = { forClosing: [] }
  const getTriggerProps = (target) => {
    const descriptor = typeof target === 'function' ? target() : target
    targets.push(descriptor)
    return { 'data-context-menu-path': descriptor.value?.path }
  }
  const { props } = assistantProps({
    useContextMenu: () => ({ getTriggerProps }),
    calls,
  })
  const [markdown] = markdownOf(props)
  const link = markdown.props.fileMentions.resolve('brief.md')
  assert.ok(link)
  assert.equal(targets.length, 1)
  assert.equal(targets[0].value.path, 'brief.md', 'without resolveFilePath the descriptor must keep the raw path')
  assert.deepEqual(link.contextMenuProps, { 'data-context-menu-path': 'brief.md' })
})

test('AssistantCell degrades safely when useContextMenu has no getTriggerProps (#4041)', () => {
  const calls = { forClosing: [] }
  const { props, opened } = assistantProps({
    useContextMenu: () => ({}),
    resolveFilePath: path => `/workspace/${path}`,
    calls,
  })
  const [markdown] = markdownOf(props)
  const link = markdown.props.fileMentions.resolve('brief.md')
  assert.ok(link)
  link.open()
  assert.deepEqual(opened, ['brief.md'])
  assert.equal(link.title, 'brief.md')
  assert.equal('contextMenuProps' in link, false)
  assert.equal(calls.forClosing.length, 1)
  assert.equal(calls.forClosing[0].getFileTriggerProps, undefined)
})


test('assistantFace injects both fileMentions and resolveFilePath for assistant-step (#4041)', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/client/index.js', import.meta.url)), 'utf8')
  assert.match(source, /import \{ fileMentionSource, sessionFilePath \} from '\.\/mention-source\.js'/)
  const start = source.indexOf('const assistantFace =')
  const end = source.indexOf('// The drawer', start)
  assert.ok(start >= 0 && end > start, 'assistantFace assembly must be present in index.js')
  const block = source.slice(start, end)
  assert.match(block, /fileMentions:\s*fileMentionSource\(ctx, sessionId\)/)
  assert.match(block, /resolveFilePath:\s*sessionFilePath\(ctx, sessionId\)/)
})
