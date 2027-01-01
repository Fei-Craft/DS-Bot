import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileMentionSource, sessionFilePath } from '../src/client/mention-source.js'

// The chat node's inline-file resolver comes from the shared `chatFileMentions`
// service; a view that shadows DSH's node must read it itself.
test('a shadowed chat node reads the shared file-mention service', () => {
  const calls = []
  const service = { forClosing: (...args) => { calls.push(args); return { resolve: () => undefined } } }
  const ctx = { get: name => (name === 'chatFileMentions' ? service : undefined) }
  const source = fileMentionSource(ctx, 'session-1')
  const owner = { turn: {}, seq: 7, openFile: () => {} }
  const trigger = () => undefined
  const resolver = source(owner, trigger)
  assert.equal(typeof resolver.resolve, 'function')
  assert.deepEqual(calls, [[owner, 'session-1', trigger]])
})

test('without the service there is no resolver, not a broken one', () => {
  const source = fileMentionSource({ get: () => undefined }, 'session-1')
  assert.equal(source({ turn: {}, seq: 1 }, () => undefined), undefined)
})

test('the service declining a closing message stays undefined', () => {
  const source = fileMentionSource({ get: () => ({ forClosing: () => undefined }) }, 'session-1')
  assert.equal(source({ turn: {}, seq: 1 }), undefined)
})

function pathCtx({ projection, cwd, binding = true, list = true } = {}) {
  return {
    sessions: {
      binding: binding
        ? id => id === 'session-1'
          ? {
            session: {
              projections: {
                faceOf: name => name === 'workingDirectory'
                  ? { getSnapshot: () => projection }
                  : undefined,
              },
            },
          }
          : undefined
        : undefined,
      list: list
        ? {
          getSnapshot: () => ({
            byId: cwd === undefined ? {} : { 'session-1': { cwd } },
          }),
        }
        : undefined,
    },
  }
}

test('sessionFilePath prefers the working-directory projection and falls back to the session cwd', () => {
  const resolve = sessionFilePath(pathCtx({ projection: '/projected', cwd: '/launch' }), 'session-1')
  assert.equal(resolve('./brief.md'), '/projected/brief.md')
  const emptyProjection = sessionFilePath(pathCtx({ projection: '', cwd: '/launch' }), 'session-1')
  assert.equal(emptyProjection('brief.md'), '/launch/brief.md')
  const missingProjection = sessionFilePath(pathCtx({ cwd: '/launch' }), 'session-1')
  assert.equal(missingProjection('brief.md'), '/launch/brief.md')
  const missingFace = sessionFilePath({
    sessions: {
      binding: () => ({ session: {} }),
      list: { getSnapshot: () => ({ byId: { 'session-1': { cwd: '/launch' } } }) },
    },
  }, 'session-1')
  assert.equal(missingFace('brief.md'), '/launch/brief.md')
})

test('sessionFilePath keeps absolute POSIX, Windows, and UNC paths unchanged', () => {
  const resolve = sessionFilePath(pathCtx({ cwd: '/launch' }), 'session-1')
  assert.equal(resolve('/abs/brief.md'), '/abs/brief.md')
  assert.equal(resolve('C:\\work\\brief.md'), 'C:\\work\\brief.md')
  assert.equal(resolve('D:/work/brief.md'), 'D:/work/brief.md')
  assert.equal(resolve('\\\\server\\share\\brief.md'), '\\\\server\\share\\brief.md')
})

test('sessionFilePath joins relative paths with the cwd style and trims separators', () => {
  const posix = sessionFilePath(pathCtx({ cwd: '/work/' }), 'session-1')
  assert.equal(posix('./brief.md'), '/work/brief.md')
  assert.equal(posix('.\\sub\\brief.md'), '/work/sub\\brief.md')
  assert.equal(posix('././brief.md'), '/work/brief.md')
  const windows = sessionFilePath(pathCtx({ cwd: 'C:\\work\\' }), 'session-1')
  assert.equal(windows('./brief.md'), 'C:\\work\\brief.md')
  assert.equal(windows('.\\sub\\brief.md'), 'C:\\work\\sub\\brief.md')
})

test('sessionFilePath uses the Windows cwd separator throughout nested paths', () => {
  const resolve = sessionFilePath(pathCtx({ projection: 'C:\\work\\', cwd: '/launch' }), 'session-1')
  assert.equal(resolve('./src/docs/brief.md'), 'C:\\work\\src\\docs\\brief.md')
  assert.equal(resolve('src\\docs/brief.md'), 'C:\\work\\src\\docs\\brief.md')
  const forward = sessionFilePath(pathCtx({ cwd: 'D:/work' }), 'session-1')
  assert.equal(forward('src\\docs/brief.md'), 'D:/work/src/docs/brief.md')
  const unc = sessionFilePath(pathCtx({ cwd: '\\\\server\\share\\work' }), 'session-1')
  assert.equal(unc('src/brief.md'), '\\\\server\\share\\work\\src\\brief.md')
})

test('sessionFilePath keeps a Windows root separate from the working directory', () => {
  const resolve = sessionFilePath(pathCtx({ cwd: 'C:\\work' }), 'session-1')
  assert.equal(resolve('\\brief.md'), '\\brief.md')
  assert.equal(resolve('\\src/brief.md'), '\\src\\brief.md')
  assert.equal(resolve('/abs/brief.md'), '/abs/brief.md')
  assert.equal(resolve('\\\\server\\share\\brief.md'), '\\\\server\\share\\brief.md')
})

test('sessionFilePath preserves literal backslashes in POSIX filenames', () => {
  const resolve = sessionFilePath(pathCtx({ cwd: '/work' }), 'session-1')
  assert.equal(resolve('src\\brief.md'), '/work/src\\brief.md')
  assert.equal(resolve('\\brief.md'), '/work/\\brief.md')
  assert.equal(resolve('/abs/brief.md'), '/abs/brief.md')
})

test('sessionFilePath returns the original value when cwd is missing or the path is not a string', () => {
  const noCwd = sessionFilePath(pathCtx({}), 'session-1')
  assert.equal(noCwd('brief.md'), 'brief.md')
  const noBinding = sessionFilePath(pathCtx({ list: false, binding: false }), 'session-1')
  assert.equal(noBinding('brief.md'), 'brief.md')
  const noCtx = sessionFilePath(undefined, 'session-1')
  assert.equal(noCtx('brief.md'), 'brief.md')
  const resolve = sessionFilePath(pathCtx({ cwd: '/work' }), 'session-1')
  assert.equal(resolve(null), null)
  assert.equal(resolve(42), 42)
})
