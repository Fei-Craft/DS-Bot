import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

import {
  clearSentHistory,
  getSentHistory,
  isCaretOnFirstLine,
  isCaretOnLastLine,
  recordSentMessage,
  seedSentHistory,
  stepComposerHistory,
} from '../ui/src/composer-history.js'
import { ZH } from '../../ds-bot/src/client/locales/zh.js'
import { JA } from '../../ds-bot/src/client/locales/ja.js'
import { KO } from '../../ds-bot/src/client/locales/ko.js'
import { ES } from '../../ds-bot/src/client/locales/es.js'
import { FR } from '../../ds-bot/src/client/locales/fr.js'
import { DE } from '../../ds-bot/src/client/locales/de.js'

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const REPO_DIR = dirname(APP_DIR)

function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (Array.isArray(node.children)) findAll(node.children, pred, out)
  if (node.props?.children !== undefined) findAll(node.props.children, pred, out)
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') {
    return `${textOf(node.children)}${textOf(node.props?.children)}`
  }
  return ''
}

function renderExpanded(element, stateHooks = []) {
  let cursor = 0
  const reactStub = {
    Fragment: 'fragment',
    memo: fn => fn,
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
      return ctx
    },
    useContext: ctx => ctx.value,
    useId: () => 'test-id',
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
    }),
    useState: (initial) => {
      const idx = cursor++
      if (stateHooks[idx] !== undefined) return stateHooks[idx]
      const val = typeof initial === 'function' ? initial() : initial
      const pair = [val, (next) => { pair[0] = typeof next === 'function' ? next(pair[0]) : next }]
      stateHooks[idx] = pair
      return pair
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: value => ({ current: value }),
    useMemo: make => make(),
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, get) => get(),
  }
  const expand = (node) => {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node === 'object' && typeof node.type === 'function') {
      const rendered = node.type({ ...(node.props ?? {}), children: node.children })
      return expand(rendered)
    }
    if (typeof node === 'object') {
      return {
        ...node,
        children: (node.children ?? []).map(expand),
      }
    }
    return node
  }
  return { reactStub, expand, stateHooks }
}

test('composer-history records sent messages per chat, deduplicates, and protects drafts', () => {
  clearSentHistory()
  recordSentMessage('chat-a', 'first prompt')
  recordSentMessage('chat-a', 'first prompt') // consecutive duplicate skipped
  recordSentMessage('chat-a', 'second prompt')
  recordSentMessage('chat-a', 'first prompt') // non-consecutive repeat preserved
  recordSentMessage('chat-a', '   ') // blank ignored
  recordSentMessage('chat-a', '[Message from Alice]\ninternal protocol') // HEADER ignored
  assert.deepEqual(getSentHistory('chat-a'), ['first prompt', 'second prompt', 'first prompt'])

  // Initial hydration skips entries already recorded so chat switching never scrambles history.
  recordSentMessage('chat-a', 'first prompt', { initial: true })
  recordSentMessage('chat-a', 'second prompt', { initial: true })
  assert.deepEqual(getSentHistory('chat-a'), ['first prompt', 'second prompt', 'first prompt'])

  // Separate chat stays isolated.
  recordSentMessage('chat-b', 'other chat')
  assert.deepEqual(getSentHistory('chat-b'), ['other chat'])

  const history = ['first', 'line1\nline2', 'latest']

  // Draft protection: ArrowUp with existing text while cursor === -1 does NOT overwrite draft.
  assert.equal(stepComposerHistory({
    key: 'ArrowUp', text: 'in progress', selectionStart: 0, selectionEnd: 0, history, cursor: -1,
  }), null)

  // Empty composer + ArrowUp recalls newest sent message.
  const s1 = stepComposerHistory({
    key: 'ArrowUp', text: '', selectionStart: 0, selectionEnd: 0, history, cursor: -1,
  })
  assert.deepEqual(s1, { text: 'latest', cursor: 2, caret: 6 })

  // ArrowUp again recalls multiline entry.
  const s2 = stepComposerHistory({
    key: 'ArrowUp', text: s1.text, selectionStart: s1.caret, selectionEnd: s1.caret, history, cursor: s1.cursor,
  })
  assert.deepEqual(s2, { text: 'line1\nline2', cursor: 1, caret: 11 })

  // Caret on second line of multiline recalled entry lets textarea move cursor up natively.
  assert.equal(isCaretOnFirstLine('line1\nline2', 11), false)
  assert.equal(isCaretOnLastLine('line1\nline2', 11), true)
  assert.equal(stepComposerHistory({
    key: 'ArrowUp', text: s2.text, selectionStart: 11, selectionEnd: 11, history, cursor: s2.cursor,
  }), null)

  // Once caret is on first line, ArrowUp recalls oldest entry.
  assert.equal(isCaretOnFirstLine('line1\nline2', 3), true)
  const s3 = stepComposerHistory({
    key: 'ArrowUp', text: s2.text, selectionStart: 3, selectionEnd: 3, history, cursor: s2.cursor,
  })
  assert.deepEqual(s3, { text: 'first', cursor: 0, caret: 5 })

  // ArrowUp at oldest entry returns null (no wrap).
  assert.equal(stepComposerHistory({
    key: 'ArrowUp', text: s3.text, selectionStart: 0, selectionEnd: 0, history, cursor: 0,
  }), null)

  // ArrowDown steps forward through history and back to empty draft.
  const d1 = stepComposerHistory({
    key: 'ArrowDown', text: s3.text, selectionStart: 5, selectionEnd: 5, history, cursor: 0,
  })
  assert.deepEqual(d1, { text: 'line1\nline2', cursor: 1, caret: 11 })

  // Non-collapsed selection lets browser handle arrow key natively.
  assert.equal(stepComposerHistory({
    key: 'ArrowDown', text: d1.text, selectionStart: 0, selectionEnd: 5, history, cursor: 1,
  }), null)

  // Caret on first line of multiline entry lets ArrowDown move to line 2 natively.
  assert.equal(stepComposerHistory({
    key: 'ArrowDown', text: d1.text, selectionStart: 2, selectionEnd: 2, history, cursor: 1,
  }), null)

  // Caret on last line steps to newest, then ArrowDown restores empty draft.
  const d2 = stepComposerHistory({
    key: 'ArrowDown', text: d1.text, selectionStart: 11, selectionEnd: 11, history, cursor: 1,
  })
  assert.deepEqual(d2, { text: 'latest', cursor: 2, caret: 6 })

  const d3 = stepComposerHistory({
    key: 'ArrowDown', text: d2.text, selectionStart: 6, selectionEnd: 6, history, cursor: 2,
  })
  assert.deepEqual(d3, { text: '', cursor: -1, caret: 0 })

  // seedSentHistory runs once per chat and preserves repeated non-consecutive latest entries.
  seedSentHistory('chat-seed', ['continue', 'fix tests', 'continue'])
  assert.deepEqual(getSentHistory('chat-seed'), ['continue', 'fix tests', 'continue'])
  seedSentHistory('chat-seed', ['older-ignored'])
  assert.deepEqual(getSentHistory('chat-seed'), ['continue', 'fix tests', 'continue'])

  // requestId deduplication prevents out-of-order echo duplicates [A, B, A].
  recordSentMessage('chat-req', 'msg A', { requestId: 'req-a' })
  recordSentMessage('chat-req', 'msg B', { requestId: 'req-b' })
  recordSentMessage('chat-req', 'msg A', { requestId: 'req-a' })
  assert.deepEqual(getSentHistory('chat-req'), ['msg A', 'msg B'])

  // Stale cursor invariant: if composer was cleared externally without resetting cursor,
  // ArrowDown does not jump into old history and ArrowUp recalls the newest entry.
  assert.equal(stepComposerHistory({
    key: 'ArrowDown', text: '', selectionStart: 0, selectionEnd: 0, history, cursor: 0,
  }), null)
  assert.deepEqual(stepComposerHistory({
    key: 'ArrowUp', text: '', selectionStart: 0, selectionEnd: 0, history, cursor: 0,
  }), { text: 'latest', cursor: 2, caret: 6 })

  clearSentHistory()
})

test('slash-command fuzzy subsequence matching ranks exact/prefix ahead of subsequence (/cpt -> /compact)', async () => {
  const bundle = await build({
    entryPoints: [join(APP_DIR, 'ui/src/composer-menus.js')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    nodePaths: [join(APP_DIR, 'node_modules')],
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const { reactStub } = renderExpanded(null)
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (name) => {
      if (name === 'react') return reactStub
      if (name === 'react-dom') return { createPortal: n => n }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected require ${name}`)
    },
  })
  const { fuzzyCommandScore, buildSlashCommands } = mod.exports

  assert.ok(fuzzyCommandScore('cpt', '/compact') > 0, '/cpt matches /compact via subsequence')
  assert.ok(fuzzyCommandScore('np', '/new-part') > 0, '/np matches /new-part via boundary subsequence')
  assert.ok(fuzzyCommandScore('comp', '/compact') > fuzzyCommandScore('cpt', '/compact'), 'prefix outranks subsequence')
  assert.equal(fuzzyCommandScore('xyz', '/compact'), 0, 'non-matching query scores 0')
  // Strict score bands: exact(400) > prefix(300) > substring(200-250) > subsequence(100-190) > secondary(<100).
  assert.ok(
    fuzzyCommandScore('a-b-c-d-e-f-g-h', 'a-b-c-d-e-f-g-h-x') === 300,
    'prefix stays at 300',
  )
  assert.ok(
    fuzzyCommandScore('abcdefgh', 'a-b-c-d-e-f-g-h') < 200,
    'boundary-heavy subsequence stays strictly below substring band (200)',
  )
  assert.ok(
    fuzzyCommandScore('sc', '/shortcuts') > fuzzyCommandScore('sc', '/side', { secondary: 'Side chat' }),
    'primary identifier subsequence outranks secondary UI label',
  )

  const classicRoster = { ready: true, byId: {}, roomsById: {}, agentOf: { s1: 'agent-1' } }
  const classicCatalog = {
    commands: [
      { name: 'compact', description: 'Summarize earlier messages' },
      { name: 'permission', description: 'Switch permission preset' },
      { name: 'plan', description: 'Plan mode' },
      { name: 'export', description: 'Export session' },
    ],
    skills: [
      { name: 'code-review', description: 'Review a pull request' },
    ],
    files: [
      ...Array.from({ length: 26 }, (_, i) => ({ path: `misc/a_b_c_${i}.txt`, kind: 'file' })),
      { path: 'abc.txt', kind: 'file' },
    ],
  }
  const cptItems = buildSlashCommands({
    roster: classicRoster,
    sessionId: 's1',
    actions: {},
    query: 'cpt',
    classicCatalog,
  })
  assert.ok(cptItems.some(item => item.name === '/compact'), 'Classic /cpt finds /compact')
  assert.equal(cptItems.some(item => item.name === '/permission'), false, 'Classic /cpt does not false-match multi-word label "Switch permission preset"')

  const npClassic = buildSlashCommands({
    roster: classicRoster,
    sessionId: 's1',
    actions: {},
    query: 'np',
    classicCatalog,
  })
  assert.equal(npClassic.some(item => item.name === '/plan'), false, 'Classic /np does not false-match "Enter plan mode"')

  const abcFiles = buildSlashCommands({
    roster: classicRoster,
    sessionId: 's1',
    actions: {},
    query: 'abc',
    classicCatalog,
  }).filter(item => item.key.startsWith('file:'))
  assert.equal(abcFiles[0]?.name, 'abc.txt', 'exact/prefix file path is not truncated by earlier weak subsequence hits')

  const crItems = buildSlashCommands({
    roster: classicRoster,
    sessionId: 's1',
    actions: {},
    query: 'cr',
    classicCatalog,
  })
  assert.ok(crItems.some(item => item.name === '/code-review'), 'Classic /cr finds /code-review skill')

  const botRoster = {
    ready: true,
    byId: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1' } },
    roomsById: {},
    agentOf: {},
  }
  const npItems = buildSlashCommands({
    roster: botRoster,
    sessionId: 'b1',
    actions: { newPart() {}, newSideChat() {}, showDetails() {}, openShortcuts() {} },
    query: 'np',
  })
  assert.ok(npItems.some(item => item.name === '/new-part'), 'Bot /np finds /new-part')
  assert.equal(npItems.some(item => item.name === '/side'), false, 'subsequence does not false-match long descriptions like "Ask without interrupting"')

  const scItems = buildSlashCommands({
    roster: botRoster,
    sessionId: 'b1',
    actions: { newPart() {}, newSideChat() {}, showDetails() {}, openShortcuts() {} },
    query: 'sc',
  })
  assert.equal(scItems[0]?.name, '/scheduled-task', 'Bot /sc ranks prefix /scheduled-task #1')
  assert.ok(scItems.some(item => item.name === '/shortcuts'), 'Bot /sc finds /shortcuts via subsequence')
  assert.equal(scItems.some(item => item.name === '/side'), false, 'Bot /sc does not false-match multi-word label "Side chat"')
})

test('CompactionRow renders Markdown summary inside settled DeepView with working Copy action', async () => {
  const bundle = await build({
    entryPoints: [join(APP_DIR, 'ui/src/session-rare-rows.js')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    nodePaths: [join(APP_DIR, 'node_modules')],
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const copied = []
  const renderedMarkdown = []
  const mod = { exports: {} }
  const stateHooks = [[true, () => {}], [false, () => {}]]
  const { reactStub, expand } = renderExpanded(null, stateHooks)
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (name === 'react') return reactStub
      if (name === 'react-dom') return { createPortal: n => n }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          MarkdownText: ({ text }) => {
            renderedMarkdown.push(text)
            return { type: 'div', props: { 'data-markdown': '' }, children: [text] }
          },
          writeClipboard: async (text) => {
            copied.push(text)
            return true
          },
        }
      }
      throw new Error(`unexpected require ${name}`)
    },
  })

  const { CompactionRow } = mod.exports
  const summary = '## Key decisions\n- Kept DeepView unified\n- Upgraded compaction summary'
  const tree = expand(reactStub.createElement(CompactionRow, {
    row: { shadowedItemCount: 12, summary },
  }))

  assert.equal(renderedMarkdown.length, 1, 'expanded CompactionRow renders summary via MarkdownText')
  assert.equal(renderedMarkdown[0], summary)
  const settledCards = findAll(tree, n => String(n.props?.className ?? '').includes('bt-q-settled'))
  assert.equal(settledCards.length, 1, 'renders inside canonical settled DeepView card')
  const expandBody = findAll(tree, n => String(n.props?.className ?? '').includes('bt-q-expand'))
  assert.equal(expandBody.length, 1, 'passes showBody so SettledFrame actually mounts the summary body')

  const copyBtn = findAll(tree, n => String(n.props?.className ?? '').includes('dsb-compaction-copy'))[0]
  assert.ok(copyBtn, 'headerAction includes Copy summary button')
  copyBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(copied, [summary])
})

test('DSH 0.3.0 tool views register cua_run_code, cordis_inspect, and new CUA action labels on DeepViewRow', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { registerBuiltinToolViews } from './ui/src/builtin-tool-views.js'
        export { ComputerToolView } from './ui/src/browser-computer-tool-views.js'
      `,
      resolveDir: APP_DIR,
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    nodePaths: [join(APP_DIR, 'node_modules')],
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives', '@deepseek-ai/dsh-client-ui-slots'],
  })
  const mod = { exports: {} }
  const { reactStub, expand } = renderExpanded(null)
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    URL,
    setTimeout,
    clearTimeout,
    require: (name) => {
      if (name === 'react') return reactStub
      if (name === 'react-dom') return { createPortal: n => n }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null, fileSizeText: n => `${n} B`, writeClipboard: async () => true }
      if (name === '@deepseek-ai/dsh-client-ui-slots') return { createSlotRegistry: () => ({ register: () => () => {} }) }
      throw new Error(`unexpected require ${name}`)
    },
  })
  const { registerBuiltinToolViews, ComputerToolView } = mod.exports

  const registered = new Map()
  const fakeRegistry = {
    register(meta, component) {
      registered.set(meta.key, component)
      return () => registered.delete(meta.key)
    },
  }
  const dispose = registerBuiltinToolViews(fakeRegistry)
  try {
    assert.ok(registered.has('cua_run_code'), 'registers cua_run_code tool view')
    assert.ok(registered.has('cordis_inspect'), 'registers cordis_inspect tool view')

    const argsOf = obj => ({ text: key => (typeof obj[key] === 'string' ? obj[key] : undefined), value: key => obj[key] })
    const CuaRunCodeView = registered.get('cua_run_code')
    const cuaTree = expand(reactStub.createElement(CuaRunCodeView, {
      toolName: 'cua_run_code',
      block: {
        args: argsOf({ description: 'Capture desktop layout', code: 'const tree = await cua.getState()' }),
        content: [
          { type: 'text', text: 'ok' },
          { type: 'file', attachment: { attachmentId: 'att-pdf', mediaType: 'application/pdf' } },
          { type: 'file', attachment: { attachmentId: 'att-png', mediaType: 'image/png' } },
        ],
      },
      phase: 'result',
      useDisclosure: () => ({ expanded: true, toggle() {}, setExpanded() {} }),
    }))
    assert.ok(textOf(cuaTree).includes('Computer script'), 'cua_run_code uses Computer script label')
    assert.ok(textOf(cuaTree).includes('Capture desktop layout'), 'cua_run_code surfaces description summary')
    const cuaShots = findAll(cuaTree, n => n.props?.className === 'dsb-tool-shots')
    assert.equal(cuaShots.length, 1, 'renders shot container for image file blocks')
    assert.equal(cuaShots[0].children.length, 1, 'excludes non-image file attachments from screenshot thumbnails')

    const CordisView = registered.get('cordis_inspect')
    const cordisWireTree = expand(reactStub.createElement(CordisView, {
      toolName: 'cordis_inspect',
      block: {
        args: argsOf({ query: { platform: 'dsh', provider: 'speechToText', method: 'listProviders', input: {} } }),
        content: [{ type: 'text', text: '{"ready":true}' }],
      },
      phase: 'result',
      useDisclosure: () => ({ expanded: true, toggle() {}, setExpanded() {} }),
    }))
    assert.ok(textOf(cordisWireTree).includes('Inspect runtime'), 'cordis_inspect uses Inspect runtime label')
    assert.ok(textOf(cordisWireTree).includes('dsh · speechToText.listProviders'), 'cordis_inspect extracts 0.3.0-rc.2 object query wire shape')

    const cordisLegacyTree = expand(reactStub.createElement(CordisView, {
      toolName: 'cordis_inspect',
      block: { args: argsOf({ service: 'speechToText' }), content: [{ type: 'text', text: '{"ready":true}' }] },
      phase: 'result',
      useDisclosure: () => ({ expanded: true, toggle() {}, setExpanded() {} }),
    }))
    assert.ok(textOf(cordisLegacyTree).includes('speechToText'), 'cordis_inspect still falls back to string args')

    const schemaTree = expand(reactStub.createElement(ComputerToolView, {
      toolName: 'cua',
      block: { argsRaw: JSON.stringify({ method: 'getActionSchema', params: { app: 'Finder' } }) },
      phase: 'result',
      useDisclosure: () => ({ expanded: false, toggle() {}, setExpanded() {} }),
    }))
    assert.ok(textOf(schemaTree).includes('Action schema'), 'maps getActionSchema to Action schema')

    const toggleTree = expand(reactStub.createElement(ComputerToolView, {
      toolName: 'cua',
      block: { argsRaw: JSON.stringify({ method: 'toggleMouse', params: { mouseButton: 'left', direction: 'down' } }) },
      phase: 'result',
      useDisclosure: () => ({ expanded: false, toggle() {}, setExpanded() {} }),
    }))
    assert.ok(textOf(toggleTree).includes('Mouse button'), 'maps toggleMouse to Mouse button')
    assert.ok(textOf(toggleTree).includes('left down'), 'renders toggleMouse mouseButton + direction detail')
  } finally {
    dispose()
  }
})

test('Copy conversation ID works with clipboard fallback + notice in Classic AgentMenu and DetailsDrawer', async () => {
  const bundle = await build({
    stdin: {
      contents: `
        export { ContextMenu } from './ds-bot/src/client/context-menu.js'
        export { DetailsDrawer } from './ds-bot/src/client/details-drawer.js'
      `,
      resolveDir: REPO_DIR,
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    nodePaths: [join(APP_DIR, 'node_modules')],
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const copied = []
  const notices = []
  const mod = { exports: {} }
  const { reactStub, expand } = renderExpanded(null)
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    window: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    require: (name) => {
      if (name === 'react') return reactStub
      if (name === 'react-dom') return { createPortal: n => n }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          MarkdownText: () => null,
          writeClipboard: async (text) => {
            copied.push(text)
            return true
          },
        }
      }
      throw new Error(`unexpected require ${name}`)
    },
  })

  const { ContextMenu, DetailsDrawer } = mod.exports
  const actions = {
    closeMenu() {},
    closeOverlay() {},
    beginAgentRename() {},
    forkSession() {},
    archiveAgentSession() {},
    notice: msg => notices.push(msg),
    reportError() {},
  }
  const roster = {
    bots: [{ id: 'b1', name: 'Chief', sessionId: 'b1-part-2', parts: ['b1-part-1'] }],
    rooms: [],
    byId: { b1: { id: 'b1', name: 'Chief', sessionId: 'b1-part-2', parts: ['b1-part-1'] } },
    roomsById: {},
    agentsById: { a1: { id: 'a1', name: 'DSH Agent' } },
    mainBotIds: [],
    exchangeTurns: {},
    memory: false,
  }

  // Classic session menu exposes Copy conversation ID.
  const agentMenuTree = expand(reactStub.createElement(ContextMenu, {
    menu: { kind: 'agent-session', agentId: 'a1', id: 'sess-classic-42', x: 100, y: 100 },
    roster,
    actions,
  }))
  const classicCopyBtn = findAll(agentMenuTree, n => n.type === 'button' && textOf(n).includes('Copy conversation ID'))[0]
  assert.ok(classicCopyBtn, 'Classic AgentMenu includes Copy conversation ID')
  classicCopyBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(copied, ['sess-classic-42'])
  assert.deepEqual(notices, ['Copied to clipboard'])

  // DetailsDrawer exposes Conversation ID copy row without polluting New tab menu.
  const hook = value => sel => sel(value)
  const drawerTree = expand(reactStub.createElement(DetailsDrawer, {
    sessionId: 'b1',
    roster,
    actions,
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useActivity: hook({}),
    useWork: hook({ bots: {}, approvals: [] }),
    useBrowserTabs: hook({}),
    useBrowserPages: hook({}),
    useComputer: hook({}),
  }))
  const drawerCopyBtn = findAll(drawerTree, n => n.type === 'button' && n.props?.['aria-label'] === 'Copy conversation ID')[0]
  assert.ok(drawerCopyBtn, 'DetailsDrawer renders Conversation ID Copy button')
  drawerCopyBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(copied, ['sess-classic-42', 'b1-part-2'])
  assert.deepEqual(notices, ['Copied to clipboard', 'Copied to clipboard'])

  // Fail-closed clipboard fallback: when neither writeClipboard nor navigator.clipboard exists, no false toast is shown.
  const noClipNotices = []
  const modNoClip = { exports: {} }
  const { reactStub: stubNoClip, expand: expandNoClip } = renderExpanded(null)
  runInNewContext(bundle.outputFiles[0].text, {
    module: modNoClip,
    exports: modNoClip.exports,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    window: { innerWidth: 1200, innerHeight: 800, addEventListener() {}, removeEventListener() {} },
    require: (name) => {
      if (name === 'react') return stubNoClip
      if (name === 'react-dom') return { createPortal: n => n }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected require ${name}`)
    },
  })
  const noClipMenu = expandNoClip(stubNoClip.createElement(modNoClip.exports.ContextMenu, {
    menu: { kind: 'agent-session', agentId: 'a1', id: 'sess-classic-42', x: 100, y: 100 },
    roster,
    actions: { ...actions, notice: msg => noClipNotices.push(msg) },
  }))
  const noClipBtn = findAll(noClipMenu, n => n.type === 'button' && textOf(n).includes('Copy conversation ID'))[0]
  noClipBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(noClipNotices, [], 'no false Copied to clipboard toast when clipboard API is unavailable')
})

test('all non-English locale dictionaries translate every new Track B UI key', () => {
  const required = ['Computer script', 'Inspect runtime', 'Action schema', 'Mouse button', 'Copy summary', 'Conversation ID']
  for (const [name, dict] of [['zh', ZH], ['ja', JA], ['ko', KO], ['es', ES], ['fr', FR], ['de', DE]]) {
    for (const key of required) {
      assert.equal(typeof dict[key], 'string', `${name} locale missing key "${key}"`)
      assert.ok(dict[key].trim().length > 0, `${name} locale empty translation for "${key}"`)
    }
  }
})
