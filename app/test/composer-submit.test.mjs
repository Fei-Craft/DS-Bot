import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

async function loadComposerSubmitWithSlashStub() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { executeNewPartStage, runComposerSubmit } from './app/ui/src/composer-submit.js'
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'composer-submit-slash-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const fileSizeText = () => '0 B'; export const fileExtension = () => ''`,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /^\.\/retryable-lazy\.js$/ }, () => ({
          path: 'retryable-lazy.js',
          namespace: 'lazy-stub',
        }))
        bundler.onLoad({ filter: /.*/, namespace: 'lazy-stub' }, () => ({
          contents: `
            export function createChunkLoader(importFn, chunkPattern) {
              return (attempt = 0) => {
                const state = globalThis.__slashStubState
                state.attempts.push({ attempt, pattern: String(chunkPattern) })
                if (state.failNext > 0) {
                  state.failNext -= 1
                  return Promise.reject(new Error('Failed to fetch dynamically imported module'))
                }
                if (typeof state.delayImport === 'function') {
                  return state.delayImport().then(() => importFn())
                }
                return importFn()
              }
            }
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /^\.\/composer-submit-slash\.js$/ }, () => ({
          path: 'composer-submit-slash.js',
          namespace: 'slash-stub',
        }))
        bundler.onLoad({ filter: /.*/, namespace: 'slash-stub' }, () => ({
          contents: `
            const state = globalThis.__slashStubState
            export async function executeNewPartStage(ctx, effectiveLine) {
              state.newPartCalls.push(effectiveLine)
              return true
            }
            export async function runSlashCommandStages(ctx, snap) {
              state.slashCalls.push(snap[1])
              if (typeof state.onSlashStages === 'function') {
                return state.onSlashStages(ctx, snap)
              }
              return true
            }
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const slashStubState = { attempts: [], failNext: 0, delayImport: null, onSlashStages: null, newPartCalls: [], slashCalls: [] }
  const module = { exports: {} }
  const sandbox = {
    module,
    exports: module.exports,
    require: (id) => {
      if (id === 'react') return { createElement: () => null, lazy: fn => fn, Suspense: () => null, useRef: v => ({ current: v }) }
      if (id === 'react-dom') return { createPortal: x => x }
      throw new Error(`Unexpected require: ${id}`)
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Promise,
    Error,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    __slashStubState: slashStubState,
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  runInNewContext(outputFiles[0].text, sandbox, { filename: 'composer-submit.test.cjs' })
  return { ...module.exports, slashStubState }
}

async function loadRealSlashModule() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { runSlashCommandStages } from './app/ui/src/composer-submit-slash.js'
      `,
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [fileURLToPath(new URL('../node_modules', import.meta.url))],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'real-slash-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const fileSizeText = () => '0 B'; export const fileExtension = () => ''`,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /side-model\.js$/ }, () => ({ path: 'side-model.js', namespace: 'side-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'side-stub' }, () => ({
          contents: `
            export const parseSideLine = (line) => line.startsWith('/side') ? { args: line.slice(5).trim(), bare: false } : null
            export const matchSideEnter = async () => ({ claim: true })
            export const submitSide = async (payload) => {
              globalThis.__realSlashState.sideSubmits.push(payload)
              return { kind: 'success' }
            }
          `,
          loader: 'js',
        }))
        bundler.onResolve({ filter: /^\.\/composer-menus\.js$/ }, () => ({ path: 'composer-menus.js', namespace: 'menus-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'menus-stub' }, () => ({
          contents: `
            export const loadComposerMenus = async () => ({ buildSlashCommands: () => [] })
            export const resolveClassicCommand = (token, commands) => (commands ?? []).find(c => c.name === token) ?? null
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const realSlashState = { sideSubmits: [] }
  const module = { exports: {} }
  const sandbox = {
    module,
    exports: module.exports,
    require: (id) => {
      if (id === 'react') return { createElement: () => null, lazy: fn => fn, Suspense: () => null, useRef: v => ({ current: v }) }
      if (id === 'react-dom') return { createPortal: x => x }
      throw new Error(`Unexpected require: ${id}`)
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    Promise,
    Error,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    __realSlashState: realSlashState,
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  runInNewContext(outputFiles[0].text, sandbox, { filename: 'composer-submit-slash.test.cjs' })
  return { ...module.exports, realSlashState }
}

function makeSubmitCtx({
  text = '/side hello',
  mounted = true,
  chatKey = 'chat-1',
  isAgentChat = false,
  actions = {},
  items = [],
  onSend,
  setError,
  setText = () => {},
  setCaret = () => {},
  setQuotes = () => {},
  setAttachments = () => {},
}) {
  const rt = { mounted, chatKey, roster: null, lastSubmitAt: 0 }
  const dr = []
  dr[1] = setText
  dr[2] = { current: text }
  dr[3] = setCaret
  dr[5] = { current: [] }
  dr[11] = setQuotes
  dr[12] = { current: 1 }
  dr[13] = { current: 1 }
  dr[14] = { current: null }
  dr[15] = { current: 0 }
  dr[16] = { current: false }
  dr[17] = () => {}
  const att = []
  att[1] = { current: items }
  att[9] = setAttachments
  att[11] = { current: new Set(items.map(i => i.previewUrl).filter(Boolean)) }
  att[12] = { current: new Map() }
  att[14] = { current: new Map() }
  const cl = []
  cl[20] = () => {}
  // [rt, originSessionId, originChatId, originDraftId, originChatKey, disabled, isAgentChat, actions, onSend, setError, dr, att, fs, cl]
  return [rt, 'sess-1', 'chat-1', 'chat-1', chatKey, false, isAgentChat, actions, onSend, setError, dr, att, [], cl]
}

test('runComposerSubmit catches slash-chunk load failure, surfaces error, and retries cleanly on next submit', async () => {
  const { runComposerSubmit, slashStubState } = await loadComposerSubmitWithSlashStub()
  slashStubState.failNext = 1

  const errors = []
  let sendCalls = 0
  const ctx = makeSubmitCtx({
    text: '/side test question',
    onSend: async () => { sendCalls += 1 },
    setError: msg => errors.push(msg),
  })

  // First submit fails dynamic import: must not reject, must show error, must not fall through to onSend.
  await runComposerSubmit(ctx)
  assert.equal(sendCalls, 0)
  assert.equal(slashStubState.slashCalls.length, 0)
  assert.ok(
    errors.some(e => typeof e === 'string' && e.includes('Failed to fetch dynamically imported module')),
    `expected chunk load error to be surfaced via setError, got: ${JSON.stringify(errors)}`,
  )

  // Second submit retries via createChunkLoader and succeeds.
  errors.length = 0
  await runComposerSubmit(ctx)
  assert.equal(sendCalls, 0)
  assert.deepEqual(slashStubState.slashCalls, ['/side test question'])
  assert.deepEqual(slashStubState.attempts.map(a => a.attempt), [0, 1])
  assert.deepEqual(errors, [null])
})

test('executeNewPartStage catches slash-chunk load failure, surfaces error, and retries cleanly on next call', async () => {
  const { executeNewPartStage, slashStubState } = await loadComposerSubmitWithSlashStub()
  slashStubState.failNext = 1

  const errors = []
  const ctx = makeSubmitCtx({
    text: '/new-part @Bot',
    onSend: async () => {},
    setError: msg => errors.push(msg),
  })

  // First call fails dynamic import: must not reject, must surface error, must return true.
  const handledOnFailure = await executeNewPartStage(ctx, '/new-part @Bot')
  assert.equal(handledOnFailure, true)
  assert.equal(slashStubState.newPartCalls.length, 0)
  assert.ok(
    errors.some(e => typeof e === 'string' && e.includes('Failed to fetch dynamically imported module')),
    `expected chunk load error to be surfaced via setError, got: ${JSON.stringify(errors)}`,
  )

  // Second call retries via createChunkLoader and succeeds.
  const handledOnRetry = await executeNewPartStage(ctx, '/new-part @Bot')
  assert.equal(handledOnRetry, true)
  assert.deepEqual(slashStubState.newPartCalls, ['/new-part @Bot'])
  assert.deepEqual(slashStubState.attempts.map(a => a.attempt), [0, 1])
})

test('runComposerSubmit aborts without clearing draft or calling onSend if chat switches or draft edits during slash chunk load', async () => {
  const { runComposerSubmit, slashStubState } = await loadComposerSubmitWithSlashStub()
  let releaseImport
  slashStubState.delayImport = () => new Promise((resolve) => { releaseImport = resolve })
  slashStubState.onSlashStages = async () => false

  const clearedTexts = []
  let sendCalls = 0
  const ctx = makeSubmitCtx({
    text: '/not-a-command',
    onSend: async () => { sendCalls += 1 },
    setError: () => {},
    setText: v => clearedTexts.push(v),
  })

  const pending = runComposerSubmit(ctx)
  // User switches to chat-2 and types new text while slash chunk is still loading.
  ctx[0].chatKey = 'chat-2'
  ctx[10][2].current = 'new draft in chat 2'
  releaseImport()
  await pending

  assert.equal(sendCalls, 0)
  assert.equal(slashStubState.slashCalls.length, 0)
  assert.deepEqual(clearedTexts, [])
  assert.equal(ctx[10][2].current, 'new draft in chat 2')

  // Also verify editSeq change in the same chat aborts before Stage 5.
  slashStubState.delayImport = null
  slashStubState.onSlashStages = async (c) => {
    c[10][12].current += 1
    c[10][2].current = 'edited while resolving'
    return false
  }
  const ctx2 = makeSubmitCtx({
    text: '/unknown-cmd',
    onSend: async () => { sendCalls += 1 },
    setError: () => {},
    setText: v => clearedTexts.push(v),
  })
  await runComposerSubmit(ctx2)
  assert.equal(sendCalls, 0)
  assert.deepEqual(clearedTexts, [])
  assert.equal(ctx2[10][2].current, 'edited while resolving')
})

test('tryClassicSlashStage aborts /permission and /feedback without clearing live draft or opening pickers when stale after ensureClassicCommands', async () => {
  const { runSlashCommandStages } = await loadRealSlashModule()

  for (const [cmd, pickerIdx] of [['/permission', 27], ['/feedback', 29]]) {
    let releaseCommands
    const clearedTexts = []
    let pickerOpened = 0
    const ctx = makeSubmitCtx({
      text: cmd,
      isAgentChat: true,
      actions: { runSessionCommand: async () => true },
      onSend: async () => {},
      setError: () => {},
      setText: v => clearedTexts.push(v),
    })
    ctx[13][22] = { current: [] }
    ctx[13][23] = { current: null }
    ctx[13][24] = { current: null }
    ctx[13][25] = () => new Promise((resolve) => { releaseCommands = resolve })
    ctx[13][pickerIdx] = () => { pickerOpened += 1 }

    const snap = [cmd, cmd, [], cmd, [], 'chat-1', 'chat-1', 'chat-1', 'sess-1']
    const pending = runSlashCommandStages(ctx, snap, () => {}, 1, 0)
    // User edits draft while ensureClassicCommands is in flight.
    ctx[10][12].current = 2
    ctx[10][2].current = 'in-progress edit'
    releaseCommands([{ name: cmd.slice(1) }])
    const handled = await pending

    assert.equal(handled, true)
    assert.equal(pickerOpened, 0)
    assert.deepEqual(clearedTexts, [])
    assert.equal(ctx[10][2].current, 'in-progress edit')
  }
})

test('trySideCommandStage passes items to clearUntouchedCommandDraft so attachments and preview URLs are cleaned up', async () => {
  const { runSlashCommandStages, realSlashState } = await loadRealSlashModule()

  const items = [{ id: 'att-1', name: 'pic.png', previewUrl: 'blob:side-1' }]
  const revoked = []
  const attachmentClears = []
  const ctx = makeSubmitCtx({
    text: '/side quick question',
    items,
    onSend: async () => {},
    setError: () => {},
    setAttachments: v => attachmentClears.push(v),
  })
  const snap = ['/side quick question', '/side quick question', [], '/side quick question', items, 'chat-1', 'chat-1', 'chat-1', 'sess-1']

  const handled = await runSlashCommandStages(ctx, snap, url => revoked.push(url), 1, 0)
  assert.equal(handled, true)
  assert.equal(realSlashState.sideSubmits.length, 1)
  assert.deepEqual(revoked, ['blob:side-1'])
  assert.equal(ctx[11][1].current.length, 0)
  assert.equal(attachmentClears.length, 1)
  assert.equal(attachmentClears[0].length, 0)
  assert.equal(ctx[11][11].current.has('blob:side-1'), false)
})
