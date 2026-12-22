import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { redactBrowserDiagnosticUrl } from '../src/host/browser/url-safety.js'
import { buildBrowserWorkerEnv, openIsolatedBotBrowser } from '../src/host/browser/worker-client.js'
import { gateScope } from '../src/host/browser/gate.js'

function writeStubPlaywright(dir, fileName = 'stub-playwright.mjs') {
  const file = join(dir, fileName)
  writeFileSync(file, `
import { EventEmitter } from 'node:events'

function makeFakePage(state) {
  const emitter = new EventEmitter()
  let currentUrl = 'about:blank'
  let closed = false
  const page = Object.assign(emitter, {
    url: () => currentUrl,
    isClosed: () => closed,
    title: async () => state.title || 'Stub Page',
    ariaSnapshot: async () => '- document:\\n  - button "Post" [ref=e1]\\n  - button "Crash" [ref=e2]\\n',
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    mainFrame: () => ({
      url: () => currentUrl,
      name: () => '',
      parentFrame: () => null,
      childFrames: () => [],
      isDetached: () => closed,
      locator: () => ({
        ariaSnapshot: async () => '- document:\\n  - button "Post" [ref=e1]\\n  - button "Crash" [ref=e2]\\n',
      }),
    }),
    frames: () => [page.mainFrame()],
    goto: async (url) => {
      currentUrl = url
      if (url.includes('/crash-rejection')) {
        // Mirrors Playwright's _CRSession._onMessage: Promise.resolve().then(() => assert(...))
        Promise.resolve().then(() => {
          throw new Error('Assertion error')
        })
        await new Promise(() => {})
      }
      if (url.includes('/crash-exception')) {
        setTimeout(() => { throw new Error('uncaught worker boom') }, 10)
        await new Promise(() => {})
      }
      return { serverAddr: async () => ({ ipAddress: '93.184.216.34', port: 443 }) }
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
    evaluate: async () => null,
    screenshot: async () => Buffer.from('fake-jpeg-bytes'),
    locator: (selector) => {
      const handle = {
        count: async () => 1,
        evaluate: async (_fn, arg) => {
          if (String(selector).includes('e1') && arg?.mode === 'click') {
            return { kind: 'post', label: 'Post', host: 'example.test' }
          }
          return null
        },
        scrollIntoViewIfNeeded: async () => {},
        click: async () => {
          if (String(selector).includes('e2')) {
            Promise.resolve().then(() => { throw new Error('Assertion error') })
            await new Promise(() => {})
          }
        },
        hover: async () => {},
      }
      handle.first = () => handle
      return handle
    },
    keyboard: { press: async () => {} },
    mouse: { wheel: async () => {} },
    goBack: async () => {},
    close: async () => { closed = true; emitter.emit('close') },
  })
  return page
}

export const chromium = {
  async connectOverCDP(endpoint) {
    const state = { endpoint, pid: process.pid }
    const page = makeFakePage(state)
    const context = Object.assign(new EventEmitter(), {
      pages: () => [page],
      newPage: async () => page,
      cookies: async () => [],
      addCookies: async () => {},
      close: async () => { context.emit('close') },
    })
    const browser = Object.assign(new EventEmitter(), {
      contexts: () => [context],
      isConnected: () => true,
      close: async () => { browser.emit('disconnected') },
    })
    return browser
  },
}
`)
  return pathToFileURL(file).href
}

test('buildBrowserWorkerEnv scrubs API keys and auth tokens while keeping proxy and Electron flags', () => {
  const env = buildBrowserWorkerEnv({
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    PLAYWRIGHT_BROWSERS_PATH: '/tmp/pw',
    DEEPSEEK_API_KEY: 'sk-secret',
    OPENAI_API_KEY: 'sk-openai',
    CUSTOM_API_KEY: 'should-drop',
    MY_SECRET: 'should-drop',
    DSH_AUTH_TOKEN: 'should-drop',
    USER_TOKEN_OK: 'keep',
  }, { electron: '44.0.0' })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH, '/tmp/pw')
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.CUSTOM_API_KEY, undefined)
  assert.equal(env.MY_SECRET, undefined)
  assert.equal(env.DSH_AUTH_TOKEN, undefined)
  assert.equal(env.USER_TOKEN_OK, 'keep')
})

test('redactBrowserDiagnosticUrl strips credentials, query strings, fragments, and non-http payloads', () => {
  assert.equal(redactBrowserDiagnosticUrl('https://alice:pw@example.com/path?token=123#frag'), 'https://example.com/path?<redacted>')
  assert.equal(redactBrowserDiagnosticUrl('https://example.com/article#top'), 'https://example.com/article')
  assert.equal(redactBrowserDiagnosticUrl('file:///tmp/private.html'), 'file:<redacted>')
  assert.equal(redactBrowserDiagnosticUrl('data:text/html,hello'), 'data:<redacted>')
  assert.equal(redactBrowserDiagnosticUrl('about:blank'), 'about:blank')
  const capped = redactBrowserDiagnosticUrl(`https://example.com/${'x'.repeat(400)}?token=1`)
  assert.ok(capped.length <= 256)
  assert.ok(capped.endsWith('…?<redacted>'))
})

test('isolated browser worker contains Playwright unhandledRejection assertions, logs redacted URL, and auto-restarts on next call', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-crash-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pwUrl = writeStubPlaywright(dir)

  const hostRejections = []
  const onHostRejection = err => hostRejections.push(err)
  process.on('unhandledRejection', onHostRejection)
  t.after(() => process.off('unhandledRejection', onHostRejection))

  const warnings = []
  const logger = {
    warn: (fmt, ...args) => warnings.push([fmt, ...args].join(' ')),
  }
  const tools = new Map()
  const disposers = []
  const ctx = {
    logger,
    effect(fn) {
      const dispose = fn()
      disposers.push(dispose)
      return () => {}
    },
    tools: {
      register(tool) { tools.set(tool.name, tool) },
    },
    get: () => undefined,
  }
  t.after(async () => {
    for (const d of disposers) await d?.()
  })

  let connectCalls = 0
  mountBrowserPlugin(ctx, {
    toolDefs: [
      {
        name: 'browser_open',
        needsBrowser: true,
        execute: (args, { session }) => session.open(args.url),
      },
      {
        name: 'browser_snapshot',
        needsBrowser: true,
        execute: (_args, { session }) => session.snapshotText(),
      },
      {
        name: 'browser_screenshot',
        needsBrowser: true,
        execute: (_args, { session }) => session.shot(),
      },
    ],
    defineTool: def => def,
    keyOf: async () => 'bot-alpha',
    profileRoot: join(dir, 'profiles'),
    headless: true,
    playwrightUrl: pwUrl,
    connect: async () => {
      connectCalls += 1
      return `http://127.0.0.1:9999/session-${connectCalls}`
    },
  })

  const openTool = tools.get('browser_open')
  const snapTool = tools.get('browser_snapshot')
  const shotTool = tools.get('browser_screenshot')

  // 1. Normal navigation works in worker #1.
  const first = await openTool.execute({ url: 'https://example.test/ok?token=secret1' }, {})
  assert.match(first, /example\.test\/ok/u)
  assert.equal(connectCalls, 1)

  // 2. Playwright internal unhandledRejection assertion kills ONLY the worker, never the host.
  await assert.rejects(
    () => openTool.execute({ url: 'https://example.test/crash-rejection?session=topsecret#hash' }, {}),
    err => {
      assert.match(err.message, /browser worker for bot-alpha stopped unexpectedly/u)
      assert.match(err.message, /Assertion error/u)
      assert.match(err.message, /https:\/\/example\.test\/crash-rejection\?<redacted>/u)
      assert.doesNotMatch(err.message, /topsecret|secret1|#hash/u)
      return true
    },
  )
  assert.equal(hostRejections.length, 0, 'host process must not receive an unhandledRejection')
  assert.ok(warnings.some(line => line.includes('https://example.test/crash-rejection?<redacted>') && line.includes('Assertion error')))
  assert.ok(warnings.every(line => !line.includes('topsecret') && !line.includes('secret1')))

  // 3. Next call automatically spawns fresh worker #2 and succeeds cleanly.
  const recovered = await openTool.execute({ url: 'https://example.test/recovered' }, {})
  assert.match(recovered, /example\.test\/recovered/u)
  assert.equal(connectCalls, 2)

  // 4. Subsequent snapshot and screenshot work on the restarted worker.
  const snap = await snapTool.execute({}, {})
  assert.match(snap, /button "Post"/u)
  const shot = await shotTool.execute({}, {})
  assert.match(shot.text, /Screenshot of https:\/\/example\.test\/recovered/u)
})

test('isolated browser worker forwards approval gate, uncaughtException isolation, handoff/resume, and clean close', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-rpc-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pwUrl = writeStubPlaywright(dir)

  let hold = null
  const seenActions = []
  const warnings = []
  const session = await openIsolatedBotBrowser({
    botId: 'bot-beta',
    profileRoot: join(dir, 'profiles'),
    playwrightUrl: pwUrl,
    connect: async () => 'http://127.0.0.1:9999/beta',
    getHold: () => hold,
    onHold: next => { hold = next },
    logger: { warn: (fmt, ...args) => warnings.push([fmt, ...args].join(' ')) },
  })
  t.after(() => session.close())

  await session.open('https://example.test/form')
  assert.equal(session.url(), 'https://example.test/form')

  // Reverse RPC gate callback rejects when host approval denies.
  await assert.rejects(
    () => gateScope.run(async action => {
      seenActions.push(action)
      throw new Error('Denied by user')
    }, () => session.click('e1')),
    /Denied by user/u,
  )
  assert.equal(seenActions.length, 1)
  assert.equal(seenActions[0].kind, 'post')

  // Reverse RPC gate callback succeeds when approved.
  const afterClick = await gateScope.run(async () => {}, () => session.click('e1'))
  assert.match(afterClick, /example\.test\/form/u)

  // Synchronous handoff / resume works on the host proxy and syncs hold state to the worker.
  const handed = session.handoff('login', 'Sign in please', { callId: 'c1', sessionId: 's1' })
  assert.match(handed, /Waiting for the user \(login\)/u)
  assert.equal(hold?.reason, 'login')
  await assert.rejects(() => session.snapshotText(), /waiting for the user/iu)
  const resumed = session.resume()
  assert.match(resumed, /yours again/u)
  assert.equal(hold, null)
  const snap = await session.snapshotText()
  assert.match(snap, /button "Post"/u)

  // Screenshot syncs lastImage and takeLastImage() clears it.
  const shot = await session.shot()
  assert.ok(shot.image)
  assert.equal(session.lastImage, shot.image)
  assert.equal(session.takeLastImage(), shot.image)
  assert.equal(session.lastImage, '')

  // Uncaught exception inside worker is also isolated and aborts session.signal.
  let aborted = false
  session.signal.addEventListener('abort', () => { aborted = true }, { once: true })
  await assert.rejects(
    () => session.open('https://example.test/crash-exception?key=dropme'),
    /uncaught worker boom/u,
  )
  assert.equal(aborted, true)
  assert.ok(warnings.some(line => line.includes('https://example.test/crash-exception?<redacted>') && !line.includes('dropme')))
})

test('isolated browser worker survives real playwright-core FrameManager.frameAttached Assertion error over CDP', async t => {
  const { createServer } = await import('node:http')
  const { WebSocketServer } = await import('ws')

  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-worker-cdp-real-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let activeSocket = null
  let rootSessionId = 'root-s1'
  let connections = 0
  const server = createServer((req, res) => {
    if (req.url === '/json/version' || req.url === '/json/version/') {
      const port = server.address().port
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        Browser: 'Chrome/134.0.0.0',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/cdp`,
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ server, path: '/cdp' })
  wss.on('connection', socket => {
    connections += 1
    activeSocket = socket
    const send = msg => { if (socket.readyState === 1) socket.send(JSON.stringify(msg)) }
    socket.on('message', raw => {
      const { id, method, params = {}, sessionId } = JSON.parse(raw.toString())
      const reply = result => send({ id, result, ...(sessionId ? { sessionId } : {}) })
      if (method === 'Browser.getVersion') {
        reply({ protocolVersion: '1.3', product: 'Chrome/134.0.0.0', userAgent: 'Chrome/134', jsVersion: '13.0' })
        return
      }
      if (method === 'Target.getBrowserContexts') { reply({ browserContextIds: ['bot:real'] }); return }
      if (method === 'Target.setDiscoverTargets') {
        if (params.discover) {
          send({
            method: 'Target.targetCreated',
            params: {
              targetInfo: {
                targetId: 'page-1', type: 'page', title: 'Real CDP',
                url: 'https://iframe-crash.example/article?token=secret', attached: false,
                browserContextId: 'bot:real', canAccessOpener: true,
              },
            },
          })
        }
        reply({})
        return
      }
      if (method === 'Target.setAutoAttach' && !sessionId) {
        send({
          method: 'Target.attachedToTarget',
          params: {
            sessionId: rootSessionId,
            targetInfo: {
              targetId: 'page-1', type: 'page', title: 'Real CDP',
              url: 'https://iframe-crash.example/article?token=secret', attached: true,
              browserContextId: 'bot:real', canAccessOpener: true,
            },
            waitingForDebugger: false,
          },
        })
        reply({})
        return
      }
      if (method === 'Page.getFrameTree') {
        reply({
          frameTree: {
            frame: {
              id: 'page-1',
              url: 'https://iframe-crash.example/article?token=secret',
              securityOrigin: 'https://iframe-crash.example',
              mimeType: 'text/html',
              loaderId: 'loader-1',
            },
          },
        })
        return
      }
      reply({})
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const client of wss.clients) client.terminate()
    await new Promise(resolve => wss.close(() => resolve()))
    await new Promise(resolve => server.close(() => resolve()))
  })
  const endpoint = `http://127.0.0.1:${server.address().port}`

  const hostRejections = []
  const onHostRejection = err => hostRejections.push(err)
  process.on('unhandledRejection', onHostRejection)
  t.after(() => process.off('unhandledRejection', onHostRejection))

  const warnings = []
  const session = await openIsolatedBotBrowser({
    botId: 'bot-real-cdp',
    profileRoot: join(dir, 'profiles'),
    connect: async () => endpoint,
    logger: { warn: (fmt, ...args) => warnings.push([fmt, ...args].join(' ')) },
  })
  t.after(() => session.close())
  assert.equal(connections, 1)
  assert.equal(session.url(), 'https://iframe-crash.example/article?token=secret')

  const aborted = new Promise(resolve => session.signal.addEventListener('abort', () => resolve(session.signal.reason), { once: true }))

  // Trigger the exact real playwright-core FrameManager.frameAttached Assertion error:
  // attach iframe-1, swap-detach without OOPIF session, then re-attach iframe-1.
  activeSocket.send(JSON.stringify({ method: 'Page.frameAttached', sessionId: rootSessionId, params: { frameId: 'iframe-1', parentFrameId: 'page-1' } }))
  activeSocket.send(JSON.stringify({ method: 'Page.frameDetached', sessionId: rootSessionId, params: { frameId: 'iframe-1', reason: 'swap' } }))
  activeSocket.send(JSON.stringify({ method: 'Page.frameAttached', sessionId: rootSessionId, params: { frameId: 'iframe-1', parentFrameId: 'page-1' } }))

  const reason = await aborted
  assert.match(String(reason?.message ?? reason), /Assertion error/u)
  assert.match(String(reason?.message ?? reason), /https:\/\/iframe-crash\.example\/article\?<redacted>/u)
  assert.doesNotMatch(String(reason?.message ?? reason), /secret/u)
  assert.equal(hostRejections.length, 0, 'real playwright-core Assertion error must not surface in host process')
  assert.ok(warnings.some(line => line.includes('Assertion error') && line.includes('https://iframe-crash.example/article?<redacted>')))

  // Fresh worker reconnects cleanly right after the crash.
  const recovered = await openIsolatedBotBrowser({
    botId: 'bot-real-cdp',
    profileRoot: join(dir, 'profiles'),
    connect: async () => endpoint,
    logger: { warn: () => {} },
  })
  t.after(() => recovered.close())
  assert.equal(connections, 2)
  assert.equal(recovered.url(), 'https://iframe-crash.example/article?token=secret')
})
