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
              return true
            }
          `,
          loader: 'js',
        }))
      },
    }],
  })

  const slashStubState = { attempts: [], failNext: 0, newPartCalls: [], slashCalls: [] }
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

function makeSubmitCtx({ text = '/side hello', mounted = true, chatKey = 'chat-1', onSend, setError }) {
  const rt = { mounted, chatKey, roster: null, lastSubmitAt: 0 }
  const dr = []
  dr[2] = { current: text }
  dr[5] = { current: [] }
  const att = []
  att[1] = { current: [] }
  att[12] = { current: new Map() }
  att[14] = { current: new Map() }
  const cl = []
  cl[20] = () => {}
  // [rt, originSessionId, originChatId, originDraftId, originChatKey, disabled, isAgentChat, actions, onSend, setError, dr, att, fs, cl]
  return [rt, 'sess-1', 'chat-1', 'chat-1', chatKey, false, false, {}, onSend, setError, dr, att, [], cl]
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
