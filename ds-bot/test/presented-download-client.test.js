import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const bundle = await build({
  stdin: {
    contents: [
      "export { downloadPresentedFile, presentedDownloadHref, hasDirectHttpOrigin } from './src/client/file-download.js'",
      "export { PresentedFiles } from './src/client/user-message.js'",
      "export { setApiTransport, hasDirectHttpTransport, call as apiCall } from './src/client/api.js'",
      "export { SaveFileAction } from './src/client/file-save.js'",
    ].join('\n'),
    resolveDir: root,
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const TICKET = 'Z'.repeat(43)

function loadSandbox({ location, fetchImpl } = {}) {
  const clicked = []
  const appended = []
  const blobs = []
  const revoked = []
  const scheduled = []
  class MockBlob {
    constructor(parts, options) {
      this.parts = parts
      this.type = options?.type ?? ''
      blobs.push(this)
    }
  }
  const MockURL = Object.assign(function MockURL(...args) { return new URL(...args) }, {
    createObjectURL: blob => `blob:test/${blobs.indexOf(blob)}`,
    revokeObjectURL: url => revoked.push(url),
  })
  const document = {
    createElement: tag => ({
      tag,
      href: '',
      download: '',
      click() { clicked.push({ href: this.href, download: this.download }) },
      remove() {},
    }),
    body: { append: el => appended.push(el) },
  }
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
    useState: value => [value, () => {}],
    useEffect: () => {},
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useLayoutEffect: () => {},
    useId: () => 'test-id',
    useSyncExternalStore: (_sub, get) => get(),
    createContext: initial => ({ value: initial, Provider: 'provider' }),
    useContext: ctx => ctx.value,
  }
  const mod = { exports: {} }
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (name) => {
      if (name === 'react') return react
      if (name === 'react-dom') return { createPortal: node => node }
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module ${name}`)
    },
    URL: MockURL,
    URLSearchParams,
    Blob: MockBlob,
    fetch: fetchImpl,
    document,
    ...(location !== undefined ? { location } : {}),
    navigator: { onLine: true },
    setTimeout: (fn, delay) => { scheduled.push({ fn, delay }); return scheduled.length },
    clearTimeout() {},
    AbortController,
    AbortSignal,
    atob,
    btoa,
  })
  return { ...mod.exports, clicked, appended, blobs, revoked, scheduled }
}

const target = { sessionId: 'part-1', seq: 12, index: 0 }

test('HTTP ticket download uses document-relative path preserving mount prefixes', async () => {
  const calls = []
  const env = loadSandbox()
  const result = await env.downloadPresentedFile(target, {
    callImpl: async (endpoint, payload) => { calls.push({ endpoint, payload }); return { ticket: TICKET } },
  })
  assert.equal(result.mode, 'http')
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ endpoint: 'presented-download-ticket', payload: { sessionId: 'part-1', seq: 12, index: 0 } }])
  const href = env.clicked[0].href
  assert.equal(href, `api/bot/presented-download?ticket=${TICKET}`)
  assert.equal(new URL(href, 'http://127.0.0.1:3080/').pathname, '/api/bot/presented-download')
  assert.equal(new URL(href, 'https://example.test/mounted/dsh/').pathname, '/mounted/dsh/api/bot/presented-download')
  assert.equal(env.blobs.length, 0)
})

test('clients without same-origin HTTP skip the ticket RPC and use chunks + Blob', async () => {
  for (const options of [
    { scope: { location: { protocol: 'file:' } } },
    { scope: { location: { protocol: 'capacitor:' } } },
    { directHttp: false },
  ]) {
    const calls = []
    const env = loadSandbox()
    const result = await env.downloadPresentedFile(target, {
      ...options,
      callImpl: async (endpoint) => {
        calls.push(endpoint)
        return { name: 'note.txt', mime: 'text/plain', bytes: Buffer.from('abc').toString('base64'), size: 3, nextOffset: 3, done: true }
      },
    })
    assert.equal(result.mode, 'blob')
    assert.deepEqual(calls, ['file-download'])
    assert.deepEqual(env.clicked, [{ href: 'blob:test/0', download: 'note.txt' }])
  }
  assert.equal(loadSandbox({ location: { protocol: 'https:' } }).hasDirectHttpOrigin(), true)
  assert.equal(loadSandbox({ location: { protocol: 'http:' } }).hasDirectHttpOrigin(), true)
})

test('real transport wiring: https:// page with encrypted remote transport uses fileChunks + Blob without calling ticket RPC or fetch', async (t) => {
  const transportCalls = []
  const fetchedUrls = []
  const env = loadSandbox({
    location: { protocol: 'https:', origin: 'https://relay.example.test', href: 'https://relay.example.test/web/' },
    fetchImpl: async (url) => {
      fetchedUrls.push(String(url))
      throw new Error(`unexpected direct HTTP fetch: ${String(url)}`)
    },
  })
  t.after(() => env.setApiTransport(null))
  // Encrypted pairing/relay transport: only file-download RPC frames cross the relay.
  env.setApiTransport(async (endpoint, payload) => {
    transportCalls.push({ endpoint, payload })
    assert.notEqual(endpoint, 'presented-download-ticket', 'remote transport must never call ticket RPC')
    return {
      name: 'relay.txt', mime: 'text/plain', bytes: Buffer.from('paired-bytes').toString('base64'),
      size: 12, nextOffset: 12, done: true,
    }
  })
  assert.equal(env.hasDirectHttpTransport(), false)

  // Through the real SaveFileAction entry with default call (no callImpl override).
  const saveTree = env.SaveFileAction({ actionUrl: 'api/present.open?sessionId=part-1&seq=12&index=0', available: false, pending: false })
  saveTree.children[0].props.onClick()
  for (let i = 0; i < 40; i++) await Promise.resolve()

  assert.deepEqual(env.clicked, [{ href: 'blob:test/0', download: 'relay.txt' }])
  assert.equal(Buffer.concat(env.blobs[0].parts).toString('utf8'), 'paired-bytes')
  assert.equal(fetchedUrls.length, 0, 'no same-origin HTTP fetch is made over relay transport')
  assert.deepEqual(transportCalls.map(item => item.endpoint), ['file-download'])

  // Through PresentedFiles default save path too.
  transportCalls.length = 0
  const tree = env.PresentedFiles({
    files: [{ name: 'relay.txt', path: '/tmp/relay.txt', sessionId: 'part-1', seq: 12, index: 0 }],
    actions: { notice: message => { throw new Error(`unexpected notice ${message}`) } },
  })
  tree.props.onOpen(tree.props.files[0])
  for (let i = 0; i < 40; i++) await Promise.resolve()
  assert.equal(env.clicked.length, 2)
  assert.equal(env.clicked[1].download, 'relay.txt')
  assert.deepEqual(transportCalls.map(item => item.endpoint), ['file-download'])
  assert.equal(fetchedUrls.length, 0)

  // Removing custom transport restores direct HTTP capability on https: pages.
  env.setApiTransport(null)
  assert.equal(env.hasDirectHttpTransport(), true)
})

test('transport-level refusal on direct HTTP still never falls back to file-download chunks', async () => {
  const calls = []
  const env = loadSandbox({ location: { protocol: 'https:' } })
  await assert.rejects(env.downloadPresentedFile(target, {
    callImpl: async (endpoint) => {
      calls.push(endpoint)
      throw Object.assign(new Error('Not available from a browser. Use the phone app or the computer.'), { code: 'bot/refused' })
    },
  }), /Not available from a browser/)
  assert.deepEqual(calls, ['presented-download-ticket'])
  assert.equal(env.blobs.length, 0)
})

test('legacy 404/405 responses fall back to chunks while auth refusals never do', async () => {
  for (const status of [404, 405, 501]) {
    const endpoints = []
    const env = loadSandbox()
    await env.downloadPresentedFile(target, {
      callImpl: async (endpoint) => {
        endpoints.push(endpoint)
        if (endpoint === 'presented-download-ticket') throw Object.assign(new Error(`HTTP ${status}`), { code: `HTTP_${status}` })
        return { name: 'a.txt', mime: 'text/plain', bytes: Buffer.from('a').toString('base64'), size: 1, nextOffset: 1, done: true }
      },
    })
    assert.deepEqual(endpoints, ['presented-download-ticket', 'file-download'])
  }

  for (const err of [
    Object.assign(new Error('unauthorized'), { code: 'HTTP_401' }),
    Object.assign(new Error('forbidden'), { code: 'HTTP_403' }),
    Object.assign(new Error('denied'), { code: 'bot/refused' }),
    Object.assign(new Error('paired'), { code: 'bot/forbidden' }),
    Object.assign(new Error('This file is no longer available'), { code: 'bot/not-found' }),
  ]) {
    const endpoints = []
    const env = loadSandbox()
    await assert.rejects(env.downloadPresentedFile(target, {
      callImpl: async (endpoint) => { endpoints.push(endpoint); throw err },
    }), err)
    assert.deepEqual(endpoints, ['presented-download-ticket'])
    assert.equal(env.blobs.length, 0)
    assert.equal(env.clicked.length, 0)
  }
})

test('legacy host in a read-only window (bot/read-only on unregistered ticket RPC) falls back to chunks', async () => {
  const endpoints = []
  const env = loadSandbox({ location: { protocol: 'https:' } })
  const result = await env.downloadPresentedFile(target, {
    callImpl: async (endpoint) => {
      endpoints.push(endpoint)
      if (endpoint === 'presented-download-ticket') {
        throw Object.assign(new Error('The Bot team is open in another dsh'), { code: 'bot/read-only' })
      }
      assert.equal(endpoint, 'file-download')
      return { name: 'ro.txt', mime: 'text/plain', bytes: Buffer.from('read-only-ok').toString('base64'), size: 12, nextOffset: 12, done: true }
    },
  })
  assert.equal(result.mode, 'blob')
  assert.deepEqual(endpoints, ['presented-download-ticket', 'file-download'])
  assert.deepEqual(env.clicked, [{ href: 'blob:test/0', download: 'ro.txt' }])
  assert.equal(Buffer.concat(env.blobs[0].parts).toString('utf8'), 'read-only-ok')
})

test('malformed ticket strings are never interpolated into download URLs', async () => {
  const env = loadSandbox()
  await env.downloadPresentedFile(target, {
    callImpl: async (endpoint) => endpoint === 'presented-download-ticket'
      ? { ticket: '../../evil?x=1' }
      : { name: 'safe.txt', mime: 'text/plain', bytes: Buffer.from('ok').toString('base64'), size: 2, nextOffset: 2, done: true },
  })
  assert.equal(env.clicked.length, 1)
  assert.equal(env.clicked[0].href, 'blob:test/0')
  assert.equal(env.presentedDownloadHref(TICKET), `api/bot/presented-download?ticket=${TICKET}`)
})

test('PresentedFiles group fallback uses the shared HTTP ticket helper and reports notice on failure', async () => {
  const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

  const groupFile = { name: 'pelican.html', path: 'H:/work/pelican.html', sessionId: 'part-1', seq: 12, index: 0 }
  // user-message.js calls api.js's fetch('api/bot', ...) in its bundled call() binding.
  const sandboxEnv = loadSandbox({
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body)
      assert.equal(body.endpoint, 'presented-download-ticket')
      return { ok: true, status: 200, async json() { return { ok: true, value: { ticket: TICKET } } } }
    },
  })
  const filesTree = sandboxEnv.PresentedFiles({ files: [groupFile], actions: { notice() { throw new Error('unexpected notice') } } })
  const first = filesTree.props.files[0]
  filesTree.props.onOpen(first)
  await tick()
  assert.deepEqual(sandboxEnv.clicked, [{ href: `api/bot/presented-download?ticket=${TICKET}`, download: '' }])

  const notices = []
  const failing = loadSandbox({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() { return { ok: false, error: { code: 'bot/refused', message: 'not allowed' } } },
    }),
  })
  const failingTree = failing.PresentedFiles({ files: [groupFile], actions: { notice: message => notices.push(message) } })
  failingTree.props.onOpen(failingTree.props.files[0])
  await tick()
  assert.equal(failing.clicked.length, 0)
  assert.deepEqual(notices, ['Could not save this file'])
})
