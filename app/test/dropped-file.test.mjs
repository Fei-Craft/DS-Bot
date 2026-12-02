import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { readDroppedFile } from '../src/dropped-file.mjs'

test('native drop reads only regular files whose size matches the attachment budget', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsbot-drop-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'attachment.txt')
  const empty = join(dir, 'empty.txt')
  await writeFile(file, 'test')
  await writeFile(empty, '')
  assert.equal(await readDroppedFile(file, 4), 'dGVzdA==')
  assert.equal(await readDroppedFile(empty, 0), '')
  assert.equal(await readDroppedFile(file, 3), null)
  assert.equal(await readDroppedFile(file, 16 * 1024 * 1024 + 1), null)
  assert.equal(await readDroppedFile(dir, 0), null)
  assert.equal(await readDroppedFile('attachment.txt', 4), null)
  if (process.platform !== 'win32') {
    const link = join(dir, 'link.txt')
    await symlink(file, link)
    assert.equal(await readDroppedFile(link, 4), null)
  }
})

test('desktop bridge accepts only an unused index of a currently dispatched trusted drop', async () => {
  const origin = 'http://127.0.0.1:41234'
  const source = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
  const calls = []
  let exposed, capture
  runInNewContext(source, {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api } },
      ipcRenderer: { on() {}, invoke: async (...args) => { calls.push(args); return 'dGVzdA==' } },
      webUtils: { getPathForFile: file => file.path },
    }),
    process: { platform: 'darwin', argv: [`--ds-bot-origin=${origin}`] },
    location: { origin },
    document: { readyState: 'loading', addEventListener() {} },
    window: { addEventListener: (type, listener, isCapture) => { if (type === 'drop' && isCapture) capture = listener } },
    Event: { NONE: 0 },
    setTimeout() {},
  })
  const files = [{ size: 4, path: '/test.txt' }, { size: 17 * 1024 * 1024, path: '/large.txt' }]
  const event = { isTrusted: false, eventPhase: 1, dataTransfer: { files: { length: files.length, item: i => files[i] } } }
  capture(event)
  assert.equal(exposed.readDroppedFile(0), null)
  event.isTrusted = true
  capture(event)
  assert.equal(exposed.readDroppedFile('/other.txt'), null)
  assert.equal(exposed.readDroppedFile(2 ** 32), null)
  assert.equal(exposed.readDroppedFile(1), null)
  assert.equal(await exposed.readDroppedFile(0), 'dGVzdA==')
  assert.equal(exposed.readDroppedFile(0), null)
  capture(event)
  event.eventPhase = 0
  assert.equal(exposed.readDroppedFile(0), null)
  assert.deepEqual(calls, [['ds-bot:read-dropped-file', '/test.txt', 4]])
})
