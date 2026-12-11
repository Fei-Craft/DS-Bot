import assert from 'node:assert/strict'
import http from 'node:http'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { install as installSideApp } from '../src/host/side-app.js'
import { LIVE_PREVIEW_ROUTE, createLivePreview, fetchConfinedLoopback, parseLivePreviewRoute, rewriteProxiedCss, rewriteProxiedHtml, rewriteProxiedJs, validateLoopbackUrl } from '../src/host/live-preview.js'
import { install as installPlugins } from '../src/host/plugins/index.js'
import { DICTIONARY, loadAllLocales } from '../src/client/i18n.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

function sideAppHarness({ webServer } = {}) {
  const listeners = new Map()
  const effects = []
  const ctx = {
    on: (name, listener) => { listeners.set(name, [...(listeners.get(name) ?? []), listener]) },
    effect: (execute, label) => { effects.push({ execute, label }) },
    get: name => (name === 'webServer' ? webServer : undefined),
  }
  const rt = {
    ctx,
    teamTools: [],
    live: new Map(),
    chatOwners: new Map([['s1', 'b1'], ['s2', 'b2']]),
    pastOwners: new Map([['s1-old', { botId: 'b1' }]]),
    groupOwners: new Map([['g1', { roomId: 'r1' }]]),
    taskOwners: new Map([['t1', { botId: 'b1' }]]),
    roomOf: () => undefined,
    roomHasImOrigin: () => false,
    botOf: id => (id === 'b1' ? { id: 'b1', sessionId: 's1', segments: [] } : id === 'b2' ? { id: 'b2', sessionId: 's2', segments: [] } : undefined),
    chatOf: id => (id === 'b1' ? 's1' : id === 'b2' ? 's2' : undefined),
    cardShown: () => {},
    warn: () => {},
    load: async () => {},
    save: async () => {},
    inData: async () => false,
    real: async p => p,
    realBeyond: async p => p,
    resolveAgent: async id => ({ id, session: { id, header: { cwd: '/tmp' } } }),
    sessionFolder: () => '/tmp',
  }
  installSideApp(rt)
  for (const { execute } of effects) execute()
  return { rt, effects }
}

async function startFixtureServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

async function invokeRoute(handler, { method = 'GET', url, headers = {}, body } = {}) {
  const listeners = new Map()
  const req = {
    method,
    url,
    headers,
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
      return this
    },
    destroy() {},
  }
  return await new Promise((resolvePromise, reject) => {
    const chunks = []
    let status
    let resHeaders = {}
    const res = {
      writeHead(code, hdrs) { status = code; resHeaders = hdrs ?? {} },
      write(chunk) { if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)) },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        resolvePromise({ status, headers: resHeaders, body: Buffer.concat(chunks) })
      },
    }
    Promise.resolve(handler(req, res)).catch(reject)
    setImmediate(() => {
      if (body !== undefined) {
        for (const fn of listeners.get('data') ?? []) fn(Buffer.isBuffer(body) ? body : Buffer.from(body))
      }
      for (const fn of listeners.get('end') ?? []) fn()
    })
  })
}

test('validateLoopbackUrl accepts loopback http(s) URLs and rejects remote, credentialed, or self-host URLs', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:4321/app?x=1').href, 'http://127.0.0.1:4321/app?x=1')
  assert.equal(validateLoopbackUrl('http://localhost:3000').href, 'http://localhost:3000/')
  assert.equal(validateLoopbackUrl('http://[::1]:5173/demo').hostname, '[::1]')

  // Non-loopback, cloud metadata, credentials, non-http schemes, and self-host origin all fail closed.
  for (const bad of [
    '',
    'not a url',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://example.com/',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.10:3000/',
    'http://127.0.0.1.evil.test:3000/',
    'http://user:pass@127.0.0.1:3000/',
  ]) {
    assert.throws(() => validateLoopbackUrl(bad, { hostOrigin: 'http://127.0.0.1:14880' }), /localhost|127\.0\.0\.1|http|credentials|valid/i, bad)
  }
  assert.throws(() => validateLoopbackUrl('http://localhost:14880/settings', { hostOrigin: 'http://127.0.0.1:14880' }), /active DS Bot host port/i)
  assert.throws(() => validateLoopbackUrl('http://127.0.0.1:14880/', { hostOrigin: 'http://localhost:14880' }), /active DS Bot host port/i)
})

test('parseLivePreviewRoute separates outer wrapper and inner doc routes and refuses malformed paths', () => {
  const tk = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/${tk}/`), { layer: 'wrapper', ticketId: tk, assetRest: '' })
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/${tk}/sub/page`), { layer: 'wrapper', ticketId: tk, assetRest: 'sub/page' })
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/doc/${tk}/`), { layer: 'doc', ticketId: tk, assetRest: '' })
  assert.deepEqual(parseLivePreviewRoute(`${LIVE_PREVIEW_ROUTE}/doc/${tk}/api/items`), { layer: 'doc', ticketId: tk, assetRest: 'api/items' })
  for (const bad of ['/api/bot-live-preview', '/api/bot-live-preview/', `/api/bot-live-preview/${tk}`, `/api/bot-live-preview/doc/${tk}`, '/api/bot-canvas/abc/x']) {
    assert.equal(parseLivePreviewRoute(bad), undefined, bad)
  }
})

test('two-layer live preview proxy isolates cookies per ticket, rewrites root-relative assets, blocks off-target redirects, and preserves open_canvas', async (t) => {
  const seenUpstreamCookies = []
  const baseUrl = await startFixtureServer(t, (req, res) => {
    seenUpstreamCookies.push(req.headers.cookie ?? '')
    if (req.url === '/') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'preview_sid=secret_preview_cookie; HttpOnly; Path=/',
      })
      res.end('<!doctype html><html><head><title>Demo App</title><link rel="stylesheet" href="/app.css"></head><body><h1>Live Demo</h1><script src="/app.js"></script></body></html>')
      return
    }
    if (req.url === '/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end("import '/@vite/client'; import { App } from '/src/App.js'; export const load = () => import('/chunks/lazy.js');")
      return
    }
    if (req.url === '/app.css') {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' })
      res.end('@import "/tokens.css"; .hero { background: url("/img/hero.png"); }')
      return
    }
    if (req.url === '/icon.svg') {
      res.writeHead(200, { 'content-type': 'image/svg+xml' })
      res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
      return
    }
    if (req.url === '/huge.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('A'.repeat(9 * 1024 * 1024))
      return
    }
    if (req.url === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }))
      return
    }
    if (req.url === '/redirect-outside') {
      res.writeHead(302, { location: 'https://evil.example/phish' })
      res.end()
      return
    }
    if (req.url === '/redirect-local') {
      res.writeHead(302, { location: '/api/state' })
      res.end()
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })

  const routes = new Map()
  const webServer = {
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
    getOrigin: () => 'http://127.0.0.1:14880',
  }
  const { rt } = sideAppHarness({ webServer })
  assert.ok(routes.has('/api/bot-canvas'), 'existing canvas route stays intact')
  assert.ok(routes.has('/api/bot-live-preview'), 'live-preview route is registered alongside canvas')
  const liveHandler = routes.get('/api/bot-live-preview')

  // Open via endpoint
  const opened = await rt.sideAppEndpoint('live-preview-open', { url: baseUrl, title: 'Demo', appearance: 'dark', viewport: 'tablet', zoom: 200, sessionId: 's1' })
  assert.equal(opened.title, 'Demo')
  assert.equal(opened.appearance, 'dark')
  assert.equal(opened.viewport, 'tablet')
  assert.equal(opened.zoom, 200)
  assert.ok(opened.frameUrl.startsWith(`http://127.0.0.1:14880${LIVE_PREVIEW_ROUTE}/${opened.ticketId}/`))

  // 1. Outer wrapper has script-src 'none' and frames the inner /doc/<ticket>/ route without allow-same-origin.
  const wrapperRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/${opened.ticketId}/` })
  assert.equal(wrapperRes.status, 200)
  assert.match(wrapperRes.headers['content-security-policy'], /script-src 'none'/)
  const wrapperHtml = wrapperRes.body.toString('utf8')
  assert.ok(wrapperHtml.includes(`${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/`))
  assert.ok(wrapperHtml.includes('sandbox="allow-scripts allow-forms"'))
  assert.equal(wrapperHtml.includes('allow-same-origin'), false)

  // 2. Inner document proxies upstream HTML, rewrites root-relative href/src, injects bridge script,
  // pins connect-src to own ticket prefix, and never leaks Set-Cookie to browser or forwards browser Cookie upstream.
  const docRes = await invokeRoute(liveHandler, {
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/`,
    headers: { cookie: 'dsb_host_auth=MUST_NEVER_LEAK' },
  })
  assert.equal(docRes.status, 200)
  assert.equal(docRes.headers['set-cookie'], undefined, 'upstream Set-Cookie must never leak to DS Bot host origin')
  const csp = docRes.headers['content-security-policy']
  assert.match(csp, new RegExp(`connect-src http://127\\.0\\.0\\.1:14880${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/ ws://127\\.0\\.0\\.1:\\d+`))
  assert.equal(csp.includes('127.0.0.1:*'), false, 'CSP must never allow wildcard localhost ports')
  assert.equal(csp.includes('localhost:*'), false, 'CSP must never allow wildcard localhost ports')
  assert.equal(csp.includes('img-src') && csp.includes('https:'), false, 'img-src must stay confined to ticket prefix')
  const docHtml = docRes.body.toString('utf8')
  assert.ok(docHtml.includes(`href="${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.css"`))
  assert.ok(docHtml.includes(`src="${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.js"`))
  assert.ok(docHtml.includes('__dsb_live_preview_bridge.js'))
  assert.ok(docHtml.includes('data-appearance="dark"'))
  assert.equal(seenUpstreamCookies[0].includes('dsb_host_auth'), false, 'browser cookies must never leak to preview target')

  // 2b. Proxied JS & CSS rewrite root-relative imports/urls for Vite/Next apps and carry sandbox CSP; SVG carries sandbox CSP.
  const jsRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.js` })
  assert.equal(jsRes.status, 200)
  assert.match(jsRes.headers['content-security-policy'], /^sandbox;/)
  const jsText = jsRes.body.toString('utf8')
  assert.ok(jsText.includes(`import '${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/@vite/client'`))
  assert.ok(jsText.includes(`from '${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/src/App.js'`))
  assert.ok(jsText.includes(`import('${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/chunks/lazy.js')`))

  const cssRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/app.css` })
  assert.equal(cssRes.status, 200)
  const cssText = cssRes.body.toString('utf8')
  assert.ok(cssText.includes(`@import "${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/tokens.css"`))
  assert.ok(cssText.includes(`url("${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/img/hero.png")`))

  const svgRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/icon.svg` })
  assert.equal(svgRes.status, 200)
  assert.match(svgRes.headers['content-security-policy'], /^sandbox;/)

  // 2c. Oversized HTML > 8 MiB resolves cleanly with 413 instead of hanging after destroy().
  const hugeRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/huge.html` })
  assert.equal(hugeRes.status, 413)

  // 3. Per-ticket cookie jar replays upstream preview_sid on follow-up requests inside same ticket.
  const apiRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/state` })
  assert.equal(apiRes.status, 200)
  assert.equal(JSON.parse(apiRes.body.toString('utf8')).cookie, 'preview_sid=secret_preview_cookie')

  // 4. Bridge JS script is served directly without hitting upstream.
  const bridgeRes = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/__dsb_live_preview_bridge.js` })
  assert.equal(bridgeRes.status, 200)
  assert.match(bridgeRes.headers['content-type'], /javascript/)
  assert.ok(bridgeRes.body.toString('utf8').includes('__dsbLivePreviewBridge'))

  // 5. Same-origin redirects rewrite onto ticket prefix; off-target redirects are blocked (403).
  const localRedir = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/redirect-local` })
  assert.equal(localRedir.status, 302)
  assert.equal(localRedir.headers.location, `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/state`)

  const badRedir = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/redirect-outside` })
  assert.equal(badRedir.status, 403)

  // 6. Updating and closing tickets work; closed ticket returns 404.
  const updated = await rt.sideAppEndpoint('live-preview-update', { ticketId: opened.ticketId, appearance: 'light', zoom: 150 })
  assert.equal(updated.appearance, 'light')
  assert.equal(updated.zoom, 150)
  await rt.sideAppEndpoint('live-preview-close', { ticketId: opened.ticketId })
  const afterClose = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/${opened.ticketId}/` })
  assert.equal(afterClose.status, 404)
})

test('open_live_preview tool emits a versioned descriptor, registers a pending open, and refuses groups/tasks', async (t) => {
  const baseUrl = await startFixtureServer(t, (_req, res) => { res.writeHead(200); res.end('ok') })
  const { rt } = sideAppHarness({ webServer: { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:14880' } })
  const openTool = rt.teamTools.find(entry => entry.name === 'open_live_preview')
  assert.ok(openTool, 'open_live_preview tool is registered')

  // Bot chat succeeds and queues pending open
  const botResult = await openTool.execute({ url: baseUrl, title: 'Harvest', appearance: 'dark', viewport: 'desktop', zoom: 200 }, { agent: { id: 's1' } })
  const descriptor = JSON.parse(botResult.split('\n')[0])
  assert.equal(descriptor.v, 1)
  assert.equal(descriptor.app, 'live-preview')
  assert.equal(descriptor.displayPath, `${baseUrl}/`)
  assert.equal(descriptor.title, 'Harvest')
  assert.equal(descriptor.ticketId, undefined, 'model-facing descriptor does not expose internal ticketId')
  assert.equal(descriptor.appearance, 'dark')
  assert.equal(descriptor.zoom, 200)
  const pending = rt.sideAppOpensView()
  assert.equal(pending.s1?.app, 'live-preview')
  assert.equal(pending.s1?.displayPath, `${baseUrl}/`)

  // Group chat and background tasks are refused cleanly for both open and inspect tools
  const groupMsg = await openTool.execute({ url: baseUrl }, { agent: { id: 'g1' } })
  assert.match(groupMsg, /own chat/i)
  const taskMsg = await openTool.execute({ url: baseUrl }, { agent: { id: 't1' } })
  assert.match(taskMsg, /Background tasks/i)

  const inspectTool = rt.teamTools.find(entry => entry.name === 'inspect_live_preview')
  assert.ok(inspectTool, 'inspect_live_preview tool is registered')
  assert.match(await inspectTool.execute({ action: 'snapshot', url: baseUrl }, { agent: { id: 'g1' } }), /own chat/i)
  assert.match(await inspectTool.execute({ action: 'snapshot', url: baseUrl }, { agent: { id: 't1' } }), /Background tasks/i)
})

test('pluginHost.deliver routes officially to bots, groups, and sessions without leaking retired deliverToTask', async () => {
  const delivered = []
  const notes = []
  let readOnlyState
  const services = new Map()
  const rt = {
    home: '/tmp/dsb-plugin-deliver-test',
    config: {},
    ctx: {
      provide: (name, svc) => { services.set(name, svc); return () => services.delete(name) },
      get: name => services.get(name),
      on: () => {},
      effect: () => {},
    },
    state: {
      bots: { b1: { id: 'b1', name: 'Agy', sessionId: 's1' } },
      rooms: { r1: { id: 'r1', name: 'Dev Group' } },
      plugins: { entries: {}, slots: {} },
    },
    teamTools: [],
    chatOwners: new Map([['s1', 'b1']]),
    pastOwners: new Map(),
    groupOwners: new Map([['g1', { roomId: 'r1', botId: 'b1' }]]),
    taskOwners: new Map([['t1', { botId: 'b1', roomId: 'r1' }]]),
    botOf: id => (id === 'b1' ? { id: 'b1', name: 'Agy', sessionId: 's1' } : undefined),
    roomOf: id => (id === 'r1' ? { id: 'r1', name: 'Dev Group' } : undefined),
    chatOf: id => (id === 'b1' ? 's1' : undefined),
    selfOf: id => (id === 's1' || id === 't1' ? 'b1' : undefined),
    readOnly: () => readOnlyState,
    load: async () => {},
    save: async () => {},
    warn: () => {},
    reapplyToolMasks: () => {},
    sendUser: async (payload) => { delivered.push(payload); return { sessionId: payload.sessionId } },
    deliver: async (payload) => { notes.push(payload); return `ex-plugin-${notes.length}` },
  }
  installPlugins(rt)
  const svc = services.get('dsBotPlugins')
  assert.ok(svc && typeof svc.registerPlugin === 'function')

  let capturedHost = null
  const dispose = svc.registerPlugin({
    id: 'ext:harvest-test',
    name: 'Harvest Test',
    category: 'dev',
    async mount(pluginHost) {
      capturedHost = pluginHost
      return { dispose: () => {} }
    },
  })
  // Enable and mount the registered native plugin
  rt.state.plugins.entries['ext:harvest-test'] = { id: 'ext:harvest-test', kind: 'native', enabled: true }
  await rt.reconcilePlugins()
  assert.ok(capturedHost, 'plugin mounted with official pluginHost')

  // 1. Resolve session context for bot, group, and background task
  assert.deepEqual(capturedHost.resolveSessionContext({ agent: { id: 's1' } }), {
    sessionId: 's1', botId: 'b1', botName: 'Agy', roomId: null, roomName: null,
  })
  assert.deepEqual(capturedHost.resolveSessionContext({ agent: { id: 'g1' } }), {
    sessionId: 'g1', botId: null, botName: null, roomId: 'r1', roomName: 'Dev Group',
  })
  assert.deepEqual(capturedHost.resolveSessionContext({ agent: { id: 't1' } }), {
    sessionId: 't1', botId: 'b1', botName: 'Agy', roomId: 'r1', roomName: 'Dev Group',
  })

  // 2. Deliver by botId (via real rt.deliver string exchangeId contract), silent bot note, roomId (with plugin tag), and validated team sessionId
  const rBot = await capturedHost.deliver({ botId: 'b1', text: 'Check PR #1', mode: 'queue', requestId: 'req-1' })
  assert.equal(rBot.ok, true)
  assert.equal(rBot.targetKind, 'bot')
  assert.equal(rBot.botId, 'b1')
  assert.equal(rBot.silent, false)
  assert.equal(rBot.exchangeId, 'ex-plugin-1', 'must extract string exchangeId from rt.deliver without spreading string indices')
  assert.deepEqual(Object.keys(rBot).filter(k => /^\d+$/.test(k)), [], 'must not leak numeric string-spread keys')

  const rSilent = await capturedHost.deliver({ botId: 'b1', text: 'Silent note', silent: true })
  assert.equal(rSilent.ok, true)
  assert.equal(rSilent.silent, true)
  assert.equal(rSilent.exchangeId, 'ex-plugin-2')
  assert.deepEqual(Object.keys(rSilent).filter(k => /^\d+$/.test(k)), [])

  const rRoom = await capturedHost.deliver({ roomId: 'r1', text: 'Preview ready', mode: 'steer' })
  assert.equal(rRoom.ok, true)
  assert.equal(rRoom.targetKind, 'room')
  assert.equal(rRoom.roomId, 'r1')

  const rSession = await capturedHost.deliver({ sessionId: 's1', text: 'Direct session delivery' })
  assert.equal(rSession.ok, true)
  assert.equal(rSession.targetKind, 'bot')
  assert.equal(rSession.exchangeId, 'ex-plugin-3')
  assert.deepEqual(Object.keys(rSession).filter(k => /^\d+$/.test(k)), [])

  assert.equal(notes.length, 3, 'bot deliveries route via rt.deliver with plugin provenance')
  assert.equal(notes[0].fromName, 'Plugin: Harvest Test')
  assert.equal(notes[0].wake, true)
  assert.equal(notes[0].idempotencyKey, 'req-1')
  assert.equal(notes[1].wake, false)
  assert.equal(delivered.length, 1, 'room delivery routes via rt.sendUser with plugin envelope')
  assert.ok(delivered[0].content[0].text.startsWith('[Plugin: Harvest Test]\n'))
  assert.equal(delivered[0].mode, 'steer')

  // 3. Invalid inputs, unowned sessionIds, read-only host, and unloaded plugin all reject cleanly
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', text: '   ' }), /non-empty/)
  await assert.rejects(() => capturedHost.deliver({ text: 'missing target' }), /botId, roomId, or sessionId/)
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', roomId: 'r1', text: 'both' }), /not both/)
  await assert.rejects(() => capturedHost.deliver({ botId: 'missing', text: 'hi' }), /Unknown Bot/)
  await assert.rejects(() => capturedHost.deliver({ sessionId: 'unowned-foreign-session', text: 'hi' }), /not owned by this Bot team/)
  await assert.rejects(() => capturedHost.deliver({ roomId: 'r1', text: 'hi', silent: true }), /only supported for Bot/)
  readOnlyState = { reason: 'locked' }
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', text: 'hi' }), /read-only/)
  readOnlyState = undefined
  dispose()
  await rt.reconcilePlugins()
  await assert.rejects(() => capturedHost.deliver({ botId: 'b1', text: 'stale timer' }), /no longer mounted/)
})

test('client live-preview sandbox forbids allow-same-origin and liveFrameSrc normalizes loopback origins', async () => {
  const { outputFiles } = await build({
    stdin: { contents: `export * from './src/client/live-preview-app.js'`, resolveDir: PLUGIN },
    bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const mod = { exports: {} }
  const react = {
    createElement: () => null,
    useCallback: fn => fn,
    useEffect() {},
    useRef: current => ({ current }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  runInNewContext(outputFiles[0].text, {
    module: mod, exports: mod.exports, console, URL, encodeURIComponent,
    window: { location: { protocol: 'http:', origin: 'http://localhost:14880' } },
    require: name => (name === 'react' ? react : {}),
  })
  const tokens = new Set(String(mod.exports.LIVE_PREVIEW_SANDBOX).split(/\s+/).filter(Boolean))
  assert.equal(tokens.has('allow-scripts'), true)
  assert.equal(tokens.has('allow-forms'), true)
  for (const forbidden of ['allow-same-origin', 'allow-popups', 'allow-top-navigation', 'allow-downloads']) {
    assert.equal(tokens.has(forbidden), false, forbidden)
  }
  assert.equal(
    mod.exports.liveFrameSrc('http://127.0.0.1:14880/api/bot-live-preview/tk/', '2', { protocol: 'http:', origin: 'http://localhost:14880' }),
    '/api/bot-live-preview/tk/?r=2',
  )
  assert.ok(rewriteProxiedHtml('<head><title>x</title></head><a href="/foo"><img srcset="/a.png 1x, /b.png 2x">', { mountPrefix: '/api/bot-live-preview/doc/tk', appearance: 'light' }).includes('/api/bot-live-preview/doc/tk/b.png 2x'))
  assert.ok(rewriteProxiedCss('body{background:url(/bg.png)}', '/api/bot-live-preview/doc/tk').includes('url(/api/bot-live-preview/doc/tk/bg.png)'))
  assert.ok(rewriteProxiedJs("import '/@vite/client'", '/api/bot-live-preview/doc/tk').includes("import '/api/bot-live-preview/doc/tk/@vite/client'"))
})

test('fetchConfinedLoopback blocks cross-origin 302 redirects before connecting and follows same-origin hops', async (t) => {
  let forbiddenHits = 0
  const forbiddenUrl = await startFixtureServer(t, (_req, res) => {
    forbiddenHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('TOP_SECRET')
  })

  const approvedUrl = await startFixtureServer(t, (req, res) => {
    if (req.url === '/hop-same') {
      res.writeHead(302, {
        location: '/landed',
        'set-cookie': 'hop_tok=ok123; Path=/',
      })
      res.end()
      return
    }
    if (req.url === '/landed') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }))
      return
    }
    if (req.url === '/redir-other-port') {
      res.writeHead(302, { location: `${forbiddenUrl}/secret` })
      res.end()
      return
    }
    if (req.url === '/redir-external') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
      return
    }
    if (req.url === '/redir-self-host') {
      res.writeHead(302, { location: 'http://127.0.0.1:14880/api/bot' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })

  const approvedOrigin = new URL(approvedUrl).origin
  const ok = await fetchConfinedLoopback(`${approvedUrl}/hop-same`, {
    approvedOrigin,
    hostOrigin: 'http://127.0.0.1:14880',
  })
  assert.equal(ok.status, 200)
  assert.equal(JSON.parse(ok.body.toString('utf8')).cookie, 'hop_tok=ok123')

  // Off-origin 302 (another loopback port, metadata IP, or DS Bot host port) must fail BEFORE connecting.
  await assert.rejects(
    () => fetchConfinedLoopback(`${approvedUrl}/redir-other-port`, { approvedOrigin, hostOrigin: 'http://127.0.0.1:14880' }),
    /off-origin|outside approved loopback/i,
  )
  await assert.rejects(
    () => fetchConfinedLoopback(`${approvedUrl}/redir-external`, { approvedOrigin, hostOrigin: 'http://127.0.0.1:14880' }),
    /loopback/i,
  )
  await assert.rejects(
    () => fetchConfinedLoopback(`${approvedUrl}/redir-self-host`, { approvedOrigin, hostOrigin: 'http://127.0.0.1:14880' }),
    /active DS Bot host port/i,
  )
  await assert.rejects(
    () => fetchConfinedLoopback(`${forbiddenUrl}/direct`, { approvedOrigin, hostOrigin: 'http://127.0.0.1:14880' }),
    /outside approved loopback/i,
  )
  assert.equal(forbiddenHits, 0, 'forbidden second loopback server must receive zero requests')
})

test('runPlaywrightInspect blocks WebSockets, confines HTTP routes via manual fetch, and closes browser if newContext throws', async (t) => {
  let forbiddenHits = 0
  const forbiddenUrl = await startFixtureServer(t, (_req, res) => {
    forbiddenHits += 1
    res.writeHead(200)
    res.end('SECRET')
  })
  const approvedUrl = await startFixtureServer(t, (req, res) => {
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><title>Clean</title><body>Hello</body>')
      return
    }
    if (req.url === '/redir-evil') {
      res.writeHead(302, { location: `${forbiddenUrl}/leak` })
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  const { rt } = sideAppHarness({ webServer: { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:14880' } })
  const live = createLivePreview(rt, { pendingOpens: new Map(), sweepOpens: () => {} })

  // 1. P2-4: if browser.newContext() throws, browser.close() must still execute (no process leak).
  let closedOnContextError = false
  const failingPw = {
    chromium: {
      launch: async () => ({
        newContext: async () => { throw new Error('simulated newContext failure') },
        close: async () => { closedOnContextError = true },
      }),
    },
  }
  await assert.rejects(
    () => live.runPlaywrightInspect({ url: `${approvedUrl}/ok`, action: 'snapshot', playwright: failingPw }),
    /simulated newContext failure/,
  )
  assert.equal(closedOnContextError, true, 'browser.close() must run even when browser.newContext() throws')

  // 2. P1-1: routeWebSocket closes WS without connectToServer(); HTTP route uses fulfill() (never bare continue())
  // and aborts cross-origin 302 before connecting to forbidden server.
  let wsHandler = null
  let httpHandler = null
  let browserClosed = false
  let contextClosed = false
  const stubPw = {
    chromium: {
      launch: async () => ({
        newContext: async () => ({
          routeWebSocket: async (_pattern, fn) => { wsHandler = fn },
          route: async (_pattern, fn) => { httpHandler = fn },
          newPage: async () => ({
            on: () => {},
            goto: async (href) => {
              // Simulate Playwright routing both an approved page and a cross-origin 302 request.
              const calls = { continued: 0, fulfilled: [], aborted: [] }
              await httpHandler({
                request: () => ({ url: () => href, method: () => 'GET', allHeaders: async () => ({}), postDataBuffer: () => null, resourceType: () => 'document' }),
                continue: async () => { calls.continued += 1 },
                fulfill: async (resp) => { calls.fulfilled.push(resp) },
                abort: async (code) => { calls.aborted.push(code) },
              })
              assert.equal(calls.continued, 0, 'HTTP(S) inspect requests must never use bare route.continue()')
              assert.equal(calls.fulfilled.length, 1)
              assert.equal(calls.fulfilled[0].status, 200)

              await httpHandler({
                request: () => ({ url: () => `${approvedUrl}/redir-evil`, method: () => 'GET', allHeaders: async () => ({}), postDataBuffer: () => null, resourceType: () => 'fetch' }),
                continue: async () => { calls.continued += 1 },
                fulfill: async (resp) => { calls.fulfilled.push(resp) },
                abort: async (code) => { calls.aborted.push(code) },
              })
              assert.deepEqual(calls.aborted, ['blockedbyclient'], 'cross-origin 302 must abort before connecting')
            },
            waitForTimeout: async () => {},
            url: () => `${approvedUrl}/ok`,
            evaluate: async () => ({ title: 'Clean', url: `${approvedUrl}/ok`, scrollWidth: 100, clientWidth: 100, horizontalOverflow: false, bodyExcerpt: 'Hello', interactiveCount: 0, interactive: [] }),
          }),
          close: async () => { contextClosed = true },
        }),
        close: async () => { browserClosed = true },
      }),
    },
  }
  const snap = await live.runPlaywrightInspect({ url: `${approvedUrl}/ok`, action: 'snapshot', playwright: stubPw })
  assert.equal(snap.ok, true)
  assert.equal(contextClosed, true)
  assert.equal(browserClosed, true)
  assert.equal(typeof wsHandler, 'function', 'context.routeWebSocket must be registered')
  let wsClosed = false
  let wsConnectedUpstream = false
  wsHandler({
    close: () => { wsClosed = true },
    connectToServer: () => { wsConnectedUpstream = true },
  })
  assert.equal(wsClosed, true, 'WebSocket route must immediately close connection')
  assert.equal(wsConnectedUpstream, false, 'WebSocket route must never connect to upstream server')
  assert.equal(forbiddenHits, 0, 'cross-origin 302 target must receive zero hits')
})

test('runPlaywrightInspect real Chromium blocks cross-origin 302 and WebSocket before connecting', async (t) => {
  let pw
  try {
    pw = await import('playwright-core')
  } catch {
    t.skip('playwright-core unavailable')
    return
  }
  let probe
  try {
    probe = await pw.chromium.launch({ headless: true })
    await probe.close()
  } catch {
    t.skip('headless Chromium binary unavailable in this environment')
    return
  }

  let forbiddenHttpHits = 0
  let forbiddenWsHits = 0
  const forbiddenServer = http.createServer((_req, res) => {
    forbiddenHttpHits += 1
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('FORBIDDEN_SECRET')
  })
  forbiddenServer.on('upgrade', (_req, socket) => {
    forbiddenWsHits += 1
    socket.destroy()
  })
  await new Promise(resolve => forbiddenServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => forbiddenServer.close(resolve)))
  const forbiddenPort = forbiddenServer.address().port
  const forbiddenBase = `http://127.0.0.1:${forbiddenPort}`

  const approvedBase = await startFixtureServer(t, (req, res) => {
    if (req.url === '/ws-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><title>WS Test</title><body><div id="state">init</div><script>
        try {
          const ws = new WebSocket('ws://127.0.0.1:${forbiddenPort}/exfil');
          ws.onclose = () => { document.getElementById('state').textContent = 'closed'; };
          ws.onerror = () => { document.getElementById('state').textContent = 'error'; };
        } catch (e) {
          document.getElementById('state').textContent = 'threw';
        }
      </script></body>`)
      return
    }
    if (req.url === '/redir-to-forbidden') {
      res.writeHead(302, { location: `${forbiddenBase}/secret` })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('ok')
  })

  const { rt } = sideAppHarness({ webServer: { register: () => () => {}, getOrigin: () => 'http://127.0.0.1:14880' } })
  const live = createLivePreview(rt, { pendingOpens: new Map(), sweepOpens: () => {} })

  const wsResult = await live.runPlaywrightInspect({ url: `${approvedBase}/ws-page`, action: 'snapshot' })
  assert.equal(wsResult.ok, true)
  assert.equal(forbiddenWsHits, 0, 'real Chromium WebSocket must be blocked before reaching target server')
  assert.equal(forbiddenHttpHits, 0)

  await assert.rejects(
    () => live.runPlaywrightInspect({ url: `${approvedBase}/redir-to-forbidden`, action: 'snapshot' }),
    /ERR_BLOCKED_BY_CLIENT|blocked|aborted/i,
  )
  assert.equal(forbiddenHttpHits, 0, 'real Chromium cross-origin 302 must be aborted before reaching redirect target')
})

test('live preview tickets canonicalize Bot session ownership and isolate cookie jars across Bots and unscoped opens', async (t) => {
  let seq = 0
  const baseUrl = await startFixtureServer(t, (req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': `user_tok=tok_${++seq}; HttpOnly; Path=/`,
      })
      res.end('<!doctype html><body>logged in</body>')
      return
    }
    if (req.url === '/whoami') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }))
      return
    }
    res.writeHead(200)
    res.end('ok')
  })

  const routes = new Map()
  const webServer = {
    register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
    getOrigin: () => 'http://127.0.0.1:14880',
  }
  const { rt } = sideAppHarness({ webServer })
  const liveHandler = routes.get('/api/bot-live-preview')

  // 1. UI open passing Bot ID ('b1') canonicalizes to 's1' so open_live_preview / inspect_live_preview share the same owner.
  const bot1Manual = await rt.sideAppEndpoint('live-preview-open', { url: `${baseUrl}/login`, sessionId: 'b1' })
  assert.equal(bot1Manual.sessionId, 's1')
  const bot1FromSession = await rt.sideAppEndpoint('live-preview-open', { url: `${baseUrl}/login`, sessionId: 's1' })
  assert.equal(bot1FromSession.ticketId, bot1Manual.ticketId, 'same Bot via botId and sessionId must unify onto one ticket')
  const bot1FromPastPart = await rt.sideAppEndpoint('live-preview-open', { url: `${baseUrl}/login`, sessionId: 's1-old' })
  assert.equal(bot1FromPastPart.ticketId, bot1Manual.ticketId, 'earlier part sessionId must canonicalize to current Bot session')

  // 2. Different Bot ('b2'/'s2') gets a separate ticket and strictly isolated cookie jar on the exact same URL.
  const bot2 = await rt.sideAppEndpoint('live-preview-open', { url: `${baseUrl}/login`, sessionId: 'b2' })
  assert.equal(bot2.sessionId, 's2')
  assert.notEqual(bot2.ticketId, bot1Manual.ticketId)

  await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${bot1Manual.ticketId}/login` })
  await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${bot2.ticketId}/login` })
  const who1 = JSON.parse((await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${bot1Manual.ticketId}/whoami` })).body.toString('utf8'))
  const who2 = JSON.parse((await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${bot2.ticketId}/whoami` })).body.toString('utf8'))
  assert.notEqual(who1.cookie, who2.cookie, 'distinct Bots must never share upstream cookie jars')

  // 3. Two unscoped (null/undefined sessionId) opens must NEVER collide on `null === null`.
  const anon1 = await rt.sideAppEndpoint('live-preview-open', { url: `${baseUrl}/login` })
  const anon2 = await rt.sideAppEndpoint('live-preview-open', { url: `${baseUrl}/login` })
  assert.equal(anon1.sessionId, null)
  assert.equal(anon2.sessionId, null)
  assert.notEqual(anon1.ticketId, anon2.ticketId, 'unscoped opens must mint distinct tickets with separate cookie jars')

  // 4. inspect_live_preview finds Bot 1's manually opened ticket, refuses Bot 2's ticket, and refuses unscoped tickets.
  const inspectTool = rt.teamTools.find(entry => entry.name === 'inspect_live_preview')
  const updOwn = await inspectTool.execute({ action: 'set_appearance', appearance: 'dark' }, { agent: { id: 's1' } })
  assert.match(updOwn, /Updated live preview.*appearance=dark/)
  const crossBot = await inspectTool.execute({ action: 'set_appearance', ticketId: bot2.ticketId, appearance: 'light' }, { agent: { id: 's1' } })
  assert.match(crossBot, /belongs to another conversation/i)
  const stealAnon = await inspectTool.execute({ action: 'set_appearance', ticketId: anon1.ticketId, appearance: 'light' }, { agent: { id: 's1' } })
  assert.match(stealAnon, /belongs to another conversation/i)
})

test('live-preview UI uses explicit literal t() calls and provides full non-English translations across all supported locales', async () => {
  await loadAllLocales()
  // Guard against dynamic t(variable) regressions in live-preview-app.js and side-app-card.js.
  for (const rel of ['src/client/live-preview-app.js', 'src/client/side-app-card.js']) {
    const src = readFileSync(join(PLUGIN, rel), 'utf8')
    const dynamicCalls = [...src.matchAll(/\bt\(\s*(?!['"`])([A-Za-z_$][\w$.]*)/g)].map(m => m[0])
    assert.deepEqual(dynamicCalls, [], `${rel} must use static literal t('...') calls only`)
  }
  const locales = ['zh', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
  const mustBeTranslated = ['Auto', 'Light mode', 'Dark mode', 'Appearance', 'Fit', 'Phone', 'Refresh', 'Ready', 'Live Preview', 'Open preview', 'Localhost only']
  const wrongIntensityWords = new Set(['少', '적음', 'Bajo', 'Faible', 'Wenig'])
  for (const loc of locales) {
    const dict = DICTIONARY[loc] ?? {}
    for (const key of mustBeTranslated) {
      assert.equal(Object.hasOwn(dict, key), true, `${loc} missing key "${key}"`)
      assert.notEqual(dict[key], key, `${loc} key "${key}" must not fall back to English`)
    }
    assert.equal(wrongIntensityWords.has(dict['Light mode']), false, `${loc} Light mode must translate as color scheme, not intensity`)
  }
})

test('live preview proxy requires host-verifiable frame auth for CORS & upstream cookies, strips forbidden headers bidirectionally, and minimizes CORS exposure', async (t) => {
  let upstreamOptionsHits = 0
  const seenRequests = []
  const baseUrl = await startFixtureServer(t, (req, res) => {
    if (req.method === 'OPTIONS') {
      upstreamOptionsHits += 1
      res.writeHead(405, { 'content-type': 'text/plain' })
      res.end('Method Not Allowed')
      return
    }
    if (req.url === '/seed') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'up_sid=jar_only_value; HttpOnly; Path=/',
      })
      res.end('<!doctype html><head></head><body>seeded</body>')
      return
    }
    if (req.url === '/api/data') {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        seenRequests.push({
          method: req.method,
          headers: { ...req.headers },
          body: Buffer.concat(chunks).toString('utf8'),
        })
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-request-id': 'req-42',
          'x-internal-debug': 'internal-only-value',
          'access-control-allow-origin': 'https://evil.example',
          'access-control-allow-credentials': 'true',
          'proxy-authenticate': 'Basic realm="upstream"',
          'sec-custom-res': 'must-strip',
          'www-authenticate': 'Bearer',
          'x-forwarded-host': 'spoofed.internal',
          connection: 'x-hop-res',
          'x-hop-res': 'must-strip',
        })
        res.end(JSON.stringify({ ok: true }))
      })
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  const routes = new Map()
  const webServer = {
    register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
    getOrigin: () => 'http://127.0.0.1:14880',
  }
  const { rt } = sideAppHarness({ webServer })
  const liveHandler = routes.get('/api/bot-live-preview')
  const opened = await rt.sideAppEndpoint('live-preview-open', { url: baseUrl, sessionId: 's1' })

  // Seed upstream cookie jar via a real HTML navigation (no Origin header).
  // HTML responses must NEVER emit ACAO so no external page can fetch() and read data-frame-token.
  const seeded = await invokeRoute(liveHandler, { url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/seed` })
  assert.equal(seeded.status, 200)
  assert.equal(seeded.headers['access-control-allow-origin'], undefined, 'HTML documents must never emit ACAO')
  const tokenMatch = /data-frame-token="([^"]+)"/.exec(seeded.body.toString('utf8'))
  assert.ok(tokenMatch && tokenMatch[1].length >= 16, 'HTML navigation must mint a per-frame authorization token')
  const frameToken = tokenMatch[1]

  // Cross-origin HTML fetch must neither receive ACAO nor mint/expose a frame token.
  const crossHtml = await invokeRoute(liveHandler, {
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/seed`,
    headers: { origin: 'null' },
  })
  assert.equal(crossHtml.status, 200)
  assert.equal(crossHtml.headers['access-control-allow-origin'], undefined)
  assert.equal(crossHtml.body.toString('utf8').includes('data-frame-token='), false)

  // 1. Authorized CORS OPTIONS preflight (Origin: null + x-dsb-preview-frame) returns 204 locally without hitting upstream.
  const preflight = await invokeRoute(liveHandler, {
    method: 'OPTIONS',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: {
      origin: 'null',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-dsb-preview-frame, Authorization, Content-Type, Last-Event-ID, X-Csrf-Token',
    },
  })
  assert.equal(preflight.status, 204)
  assert.equal(upstreamOptionsHits, 0, 'CORS preflight must be answered by proxy, not forwarded upstream')
  assert.equal(preflight.headers['access-control-allow-origin'], '*')
  assert.equal(preflight.headers['access-control-allow-credentials'], undefined, 'must never emit ACAC with wildcard origin')
  assert.match(preflight.headers['access-control-allow-methods'], /\bPOST\b/)
  assert.match(preflight.headers['access-control-allow-methods'], /\bPATCH\b/)
  assert.equal(preflight.headers['access-control-allow-headers'], 'x-dsb-preview-frame, authorization, content-type, last-event-id, x-csrf-token')
  assert.equal(preflight.headers['access-control-max-age'], '600')

  // 2. Preflight from external origin or without x-dsb-preview-frame fails closed with 403 and zero ACAO.
  const evilOriginPreflight = await invokeRoute(liveHandler, {
    method: 'OPTIONS',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: {
      origin: 'https://evil.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-dsb-preview-frame, content-type',
    },
  })
  assert.equal(evilOriginPreflight.status, 403)
  assert.equal(evilOriginPreflight.headers['access-control-allow-origin'], undefined)

  const noFrameAuthPreflight = await invokeRoute(liveHandler, {
    method: 'OPTIONS',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: {
      origin: 'null',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, authorization',
    },
  })
  assert.equal(noFrameAuthPreflight.status, 403)
  assert.equal(noFrameAuthPreflight.headers['access-control-allow-origin'], undefined)

  // Forbidden headers requested alongside x-dsb-preview-frame are stripped fail-closed.
  const mixedPreflight = await invokeRoute(liveHandler, {
    method: 'OPTIONS',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: {
      origin: 'null',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'x-dsb-preview-frame, cookie, sec-fetch-site, x-forwarded-for, proxy-authorization, authorization',
    },
  })
  assert.equal(mixedPreflight.status, 204)
  assert.equal(mixedPreflight.headers['access-control-allow-headers'], 'x-dsb-preview-frame, authorization')

  // 3. Disallowed preflight method, disallowed direct method, wrapper OPTIONS, and off-origin OPTIONS all fail closed.
  const badPreflightMethod = await invokeRoute(liveHandler, {
    method: 'OPTIONS',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: { origin: 'null', 'access-control-request-method': 'TRACE', 'access-control-request-headers': 'x-dsb-preview-frame' },
  })
  assert.equal(badPreflightMethod.status, 405)
  assert.equal(badPreflightMethod.headers['access-control-allow-origin'], undefined)

  const badDirectMethod = await invokeRoute(liveHandler, {
    method: 'TRACE',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
  })
  assert.equal(badDirectMethod.status, 405)

  const wrapperOptions = await invokeRoute(liveHandler, {
    method: 'OPTIONS',
    url: `${LIVE_PREVIEW_ROUTE}/${opened.ticketId}/`,
    headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-dsb-preview-frame' },
  })
  assert.equal(wrapperOptions.status, 405)

  const offOriginOptions = await invokeRoute(liveHandler, {
    method: 'OPTIONS',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}//evil.example/x`,
    headers: { origin: 'null', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-dsb-preview-frame' },
  })
  assert.equal(offOriginOptions.status, 403)

  // 4. Unauthorized cross-origin POST/GET never attach upstream cookies or emit ACAO for API data.
  const unauthedEvilGet = await invokeRoute(liveHandler, {
    method: 'GET',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(unauthedEvilGet.status, 403)
  assert.equal(seenRequests.length, 0)

  const unauthedOpaquePost = await invokeRoute(liveHandler, {
    method: 'POST',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: { origin: 'null', 'content-type': 'application/json' },
    body: JSON.stringify({ forged: true }),
  })
  assert.equal(unauthedOpaquePost.status, 403)
  assert.equal(seenRequests.length, 0, 'unauthorized opaque-origin write must fail before reaching upstream')

  const unauthedOpaqueGet = await invokeRoute(liveHandler, {
    method: 'GET',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: { origin: 'null' },
  })
  assert.equal(unauthedOpaqueGet.status, 200)
  assert.equal(unauthedOpaqueGet.headers['access-control-allow-origin'], undefined, 'unauthenticated cross-origin API read must not get ACAO')
  assert.equal(seenRequests.length, 1)
  assert.equal(seenRequests[0].headers.cookie, undefined, 'unauthenticated cross-origin request must never receive upstream ticket cookies')

  // 5. Authorized POST forwards safe SPA headers while stripping frame token, host cookies, origin/referer/sec/proxy/hop headers,
  //    and response filtering strips forbidden categories & exposes ONLY the minimal CORS response header allowlist.
  const postRes = await invokeRoute(liveHandler, {
    method: 'POST',
    url: `${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/api/data`,
    headers: {
      'x-dsb-preview-frame': frameToken,
      'content-type': 'application/json',
      authorization: 'Bearer app_token_123',
      'last-event-id': 'bootA:99',
      'x-csrf-token': 'csrf_abc',
      'if-none-match': '"v1"',
      cookie: 'dsh-auth-host=HOST_SECRET_MUST_NOT_LEAK',
      origin: 'null',
      referer: `http://127.0.0.1:14880${LIVE_PREVIEW_ROUTE}/doc/${opened.ticketId}/`,
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'cors',
      'x-forwarded-for': '203.0.113.5',
      'proxy-authorization': 'Basic bad',
      connection: 'x-hop-req',
      'x-hop-req': 'must-not-forward',
    },
    body: JSON.stringify({ hello: 'world' }),
  })
  assert.equal(postRes.status, 200)
  assert.equal(postRes.headers['access-control-allow-origin'], '*')
  assert.equal(postRes.headers['access-control-allow-credentials'], undefined, 'upstream ACAC must be stripped')
  assert.equal(postRes.headers['proxy-authenticate'], undefined, 'upstream proxy-* response header must be stripped')
  assert.equal(postRes.headers['sec-custom-res'], undefined, 'upstream sec-* response header must be stripped')
  assert.equal(postRes.headers['www-authenticate'], undefined, 'upstream www-authenticate must be stripped')
  assert.equal(postRes.headers['x-forwarded-host'], undefined, 'upstream x-forwarded-* response header must be stripped')
  assert.equal(postRes.headers['x-hop-res'], undefined, 'upstream Connection hop-by-hop header must be stripped')
  assert.equal(postRes.headers['access-control-expose-headers'], 'x-request-id', 'only explicitly allowlisted headers may be CORS-exposed')
  assert.equal((postRes.headers['access-control-expose-headers'] ?? '').includes('x-internal-debug'), false, 'upstream internal custom headers must not be auto-exposed')

  assert.equal(seenRequests.length, 2)
  const forwarded = seenRequests[1]
  assert.equal(forwarded.method, 'POST')
  assert.equal(forwarded.body, JSON.stringify({ hello: 'world' }))
  assert.equal(forwarded.headers.authorization, 'Bearer app_token_123')
  assert.equal(forwarded.headers['last-event-id'], 'bootA:99')
  assert.equal(forwarded.headers['x-csrf-token'], 'csrf_abc')
  assert.equal(forwarded.headers['if-none-match'], '"v1"')
  assert.equal(forwarded.headers.cookie, 'up_sid=jar_only_value', 'only upstream per-ticket cookie jar may be sent')
  assert.equal(forwarded.headers['x-dsb-preview-frame'], undefined, 'host frame auth header must never leak upstream')
  assert.equal(forwarded.headers.origin, undefined)
  assert.equal(forwarded.headers.referer, undefined)
  assert.equal(forwarded.headers['sec-fetch-site'], undefined)
  assert.equal(forwarded.headers['sec-fetch-mode'], undefined)
  assert.equal(forwarded.headers['x-forwarded-for'], undefined)
  assert.equal(forwarded.headers['proxy-authorization'], undefined)
  assert.equal(forwarded.headers['x-hop-req'], undefined)
})

test('live preview real Chromium sandboxed iframe completes JSON POST, Bearer auth, custom headers, XHR, and SSE reconnect while blocking independent pages that know the ticket URL', async (t) => {
  let pw
  try {
    pw = await import('playwright-core')
  } catch {
    t.skip('playwright-core unavailable')
    return
  }
  let browser
  try {
    browser = await pw.chromium.launch({ headless: true })
  } catch {
    t.skip('headless Chromium binary unavailable in this environment')
    return
  }

  let upstreamOptionsHits = 0
  let hostCookieLeaks = 0
  let originNullLeaks = 0
  let feedCalls = 0
  let seenLastEventId = ''
  let attackerAuthedHits = 0
  let upstreamBase = ''

  const upstreamServer = http.createServer((req, res) => {
    if (String(req.headers.cookie ?? '').includes('HOST_SECRET')) hostCookieLeaks += 1
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] === 'cross-site') originNullLeaks += 1
    if (req.method === 'OPTIONS') {
      upstreamOptionsHits += 1
      res.writeHead(405, { 'content-type': 'text/plain' })
      res.end('OPTIONS not supported')
      return
    }
    const url = new URL(req.url ?? '/', 'http://upstream.invalid')
    if (url.pathname === '/' && !String(req.headers.cookie ?? '').includes('up_sess=valid') && !url.searchParams.has('token')) {
      res.writeHead(303, { location: '/?token=launch123' })
      res.end()
      return
    }
    if (url.pathname === '/' && url.searchParams.get('token') === 'launch123') {
      res.writeHead(303, {
        location: './',
        'set-cookie': 'up_sess=valid; HttpOnly; SameSite=Strict; Path=/',
      })
      res.end()
      return
    }
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Dynamic SPA</title></head><body><div id="status">loading</div><script>
        (async () => {
          const out = { origin: window.origin };
          try {
            // 1. Relative JSON POST with Authorization + custom header + credentials: include
            const r1 = await fetch('api/rpc', {
              method: 'POST',
              credentials: 'include',
              headers: { 'content-type': 'application/json', 'authorization': 'Bearer spa-jwt', 'x-client-mode': 'live' },
              body: JSON.stringify({ op: 'state' }),
            });
            out.rpcStatus = r1.status;
            out.rpcRequestId = r1.headers.get('x-request-id');
            out.rpcInternalHidden = r1.headers.get('x-internal-debug');
            out.rpcBody = await r1.json();

            // 2. Request object targeting root-relative path with JSON body + credentials: include
            const reqObj = new Request('/api/from-request', {
              method: 'POST',
              credentials: 'include',
              headers: { 'content-type': 'application/json', 'x-via': 'request-obj' },
              body: JSON.stringify({ ok: 1 }),
            });
            const r2 = await fetch(reqObj);
            out.reqObjBody = await r2.json();

            // 3. Absolute URL targeting upstream's own origin
            const r3 = await fetch(${JSON.stringify(upstreamBase)} + '/api/from-origin', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ originRewrite: true }),
            });
            out.originRewriteBody = await r3.json();

            // 4. XMLHttpRequest with withCredentials = true and Authorization header
            out.xhrBody = await new Promise((resolve, reject) => {
              const xhr = new XMLHttpRequest();
              xhr.open('POST', '/api/xhr');
              xhr.withCredentials = true;
              xhr.setRequestHeader('content-type', 'application/json');
              xhr.setRequestHeader('authorization', 'Bearer xhr-jwt');
              xhr.onload = () => resolve(JSON.parse(xhr.responseText));
              xhr.onerror = () => reject(new Error('xhr network error'));
              xhr.send(JSON.stringify({ via: 'xhr' }));
            });

            // 5. Fetch-based SSE with Last-Event-ID reconnect (exact DS Bot openFeed pattern)
            const s1 = await fetch('api/feed', { cache: 'no-store' });
            const t1 = await s1.text();
            const s2 = await fetch('api/feed?after=1', { cache: 'no-store', headers: { 'Last-Event-ID': 'boot1:1' } });
            const t2 = await s2.text();
            out.sseFirst = t1.includes('"step":1');
            out.sseResumed = t2.includes('"resumed":true');

            // 6. Native EventSource with withCredentials: true
            out.esMessage = await new Promise((resolve, reject) => {
              const es = new EventSource('/api/es', { withCredentials: true });
              es.addEventListener('ping', (ev) => { es.close(); resolve(JSON.parse(ev.data)); });
              es.onerror = () => { es.close(); reject(new Error('eventsource error')); };
            });

            out.done = true;
          } catch (err) {
            out.error = String(err && err.message || err);
          }
          window.__probeResult = out;
          document.getElementById('status').textContent = out.done ? 'READY' : ('ERR:' + out.error);
        })();
      </script></body></html>`)
      return
    }
    if (url.pathname === '/api/attacker-probe') {
      if (String(req.headers.cookie ?? '').includes('up_sess=valid')) attackerAuthedHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ secret: String(req.headers.cookie ?? '').includes('up_sess=valid') ? 'LEAKED' : 'NO_AUTH' }))
      return
    }
    if (url.pathname === '/api/rpc' || url.pathname === '/api/from-request' || url.pathname === '/api/from-origin' || url.pathname === '/api/xhr') {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        if (!String(req.headers.cookie ?? '').includes('up_sess=valid')) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'missing upstream session cookie' }))
          return
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-request-id': 'ok-req-1',
          'x-internal-debug': 'hidden-internal',
        })
        res.end(JSON.stringify({
          path: url.pathname,
          auth: req.headers.authorization ?? null,
          mode: req.headers['x-client-mode'] ?? null,
          via: req.headers['x-via'] ?? null,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
        }))
      })
      return
    }
    if (url.pathname === '/api/feed') {
      if (!String(req.headers.cookie ?? '').includes('up_sess=valid')) {
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.end('unauthorized')
        return
      }
      feedCalls += 1
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
      if (feedCalls === 1) {
        res.write('id: boot1:1\nevent: hello\ndata: {"step":1}\n\n: rotate\n\n')
        res.end()
      } else {
        seenLastEventId = String(req.headers['last-event-id'] ?? '')
        res.write(`id: boot1:2\nevent: live\ndata: ${JSON.stringify({ resumed: seenLastEventId === 'boot1:1' })}\n\n`)
        res.end()
      }
      return
    }
    if (url.pathname === '/api/es') {
      if (!String(req.headers.cookie ?? '').includes('up_sess=valid') || url.searchParams.has('__dsb_ft')) {
        res.writeHead(401, { 'content-type': 'text/plain' })
        res.end('unauthorized or leaked token param')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' })
      res.write('event: ping\ndata: {"es":true}\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end('not found')
  })

  await new Promise(resolve => upstreamServer.listen(0, '127.0.0.1', resolve))
  upstreamBase = `http://127.0.0.1:${upstreamServer.address().port}`

  let proxyPort = 0
  const { rt } = sideAppHarness({ webServer: { register: () => () => {}, getOrigin: () => `http://127.0.0.1:${proxyPort}` } })
  const live = createLivePreview(rt, { pendingOpens: new Map(), sweepOpens: () => {} })
  const proxyServer = http.createServer((req, res) => { void live.routeHandler(req, res) })
  await new Promise(resolve => proxyServer.listen(0, '127.0.0.1', resolve))
  proxyPort = proxyServer.address().port

  const attackerServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><body>attacker</body>')
  })
  await new Promise(resolve => attackerServer.listen(0, '127.0.0.1', resolve))
  const attackerBase = `http://127.0.0.1:${attackerServer.address().port}`

  t.after(async () => {
    try { await browser.close() } catch { /* ignore */ }
    await new Promise(resolve => attackerServer.close(resolve))
    await new Promise(resolve => proxyServer.close(resolve))
    await new Promise(resolve => upstreamServer.close(resolve))
  })

  const ticket = live.openTicket({ url: `${upstreamBase}/`, sessionId: 's1' })
  const frameUrl = live.frameUrlOf(ticket)
  const docBaseUrl = `http://127.0.0.1:${proxyPort}${LIVE_PREVIEW_ROUTE}/doc/${ticket.id}/`

  const context = await browser.newContext()
  // Plant a DS Bot host session cookie on the proxy origin to prove it never leaks into upstream requests.
  await context.addCookies([{
    name: 'dsh-auth-host',
    value: 'HOST_SECRET_TOKEN',
    url: `http://127.0.0.1:${proxyPort}/`,
    httpOnly: true,
    sameSite: 'Strict',
  }])
  const page = await context.newPage()
  const consoleErrors = []
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()) })

  await page.goto(frameUrl, { waitUntil: 'domcontentloaded' })
  const inner = page.frames()[1]
  assert.ok(inner, 'inner sandboxed live-preview iframe must mount')
  await inner.waitForFunction(() => Boolean(window.__probeResult), { timeout: 10_000 })
  const result = await inner.evaluate(() => window.__probeResult)

  // Regression: an independent webpage AND its own opaque-origin sandboxed iframe (`Origin: null`)
  // knowing the exact live ticket URL must NEVER be able to read HTML, read authenticated API data,
  // or perform POST writes through the ticket's upstream cookie jar.
  const attackerPage = await context.newPage()
  await attackerPage.goto(`${attackerBase}/`, { waitUntil: 'domcontentloaded' })
  const attackerResults = await attackerPage.evaluate(async (docUrl) => {
    const attempt = async (fn) => {
      try { return { ok: true, value: await fn() } }
      catch (err) { return { ok: false, error: String(err && err.message || err) } }
    }
    const directHtml = await attempt(async () => (await fetch(docUrl)).text())
    const directGet = await attempt(async () => (await fetch(`${docUrl}api/attacker-probe`)).text())
    const directPost = await attempt(async () => (await fetch(`${docUrl}api/attacker-probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hijack: true }),
    })).text())
    const sandboxed = await new Promise((resolve) => {
      const iframe = document.createElement('iframe')
      iframe.setAttribute('sandbox', 'allow-scripts')
      window.addEventListener('message', (ev) => {
        if (ev.data && ev.data.type === 'attacker-sandbox-done') resolve(ev.data.res)
      }, { once: true })
      iframe.srcdoc = `<script>
        (async () => {
          const run = async (fn) => { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: String(e && e.message || e) }; } };
          const res = {
            origin: window.origin,
            html: await run(async () => (await fetch(${JSON.stringify(docUrl)})).text()),
            get: await run(async () => (await fetch(${JSON.stringify(`${docUrl}api/attacker-probe`)})).text()),
            post: await run(async () => (await fetch(${JSON.stringify(`${docUrl}api/attacker-probe`)}, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: '{"hijack":true}',
            })).text()),
          };
          parent.postMessage({ type: 'attacker-sandbox-done', res }, '*');
        })();
      </script>`
      document.body.appendChild(iframe)
    })
    return { directHtml, directGet, directPost, sandboxed }
  }, docBaseUrl)

  await context.close()

  assert.equal(result.error, undefined, `expected zero SPA errors, got: ${result.error}`)
  assert.equal(result.done, true)
  assert.equal(result.origin, 'null', 'inner iframe must stay in an opaque sandboxed origin (no allow-same-origin)')
  assert.equal(result.rpcStatus, 200)
  assert.equal(result.rpcRequestId, 'ok-req-1', 'allowlisted x-request-id must be readable via Access-Control-Expose-Headers')
  assert.equal(result.rpcInternalHidden, null, 'non-allowlisted upstream internal headers must not be exposed to JS')
  assert.equal(result.rpcBody.auth, 'Bearer spa-jwt')
  assert.equal(result.rpcBody.mode, 'live')
  assert.equal(result.reqObjBody.via, 'request-obj')
  assert.equal(result.originRewriteBody.body.originRewrite, true)
  assert.equal(result.xhrBody.auth, 'Bearer xhr-jwt')
  assert.equal(result.sseFirst, true)
  assert.equal(result.sseResumed, true)
  assert.equal(seenLastEventId, 'boot1:1')
  assert.deepEqual(result.esMessage, { es: true })
  assert.deepEqual(consoleErrors, [], `expected zero browser console errors, got: ${consoleErrors.join('; ')}`)
  assert.equal(upstreamOptionsHits, 0, 'upstream must never receive browser CORS OPTIONS preflights')
  assert.equal(hostCookieLeaks, 0, 'DS Bot host cookie must never leak to upstream')
  assert.equal(originNullLeaks, 0, 'opaque Origin: null / sec-fetch-site: cross-site must never leak to upstream')

  // Attacker page + attacker sandboxed iframe (`Origin: null`) must all be blocked with zero authenticated upstream hits.
  assert.equal(attackerResults.directHtml.ok, false)
  assert.equal(attackerResults.directGet.ok, false)
  assert.equal(attackerResults.directPost.ok, false)
  assert.equal(attackerResults.sandboxed.origin, 'null')
  assert.equal(attackerResults.sandboxed.html.ok, false)
  assert.equal(attackerResults.sandboxed.get.ok, false)
  assert.equal(attackerResults.sandboxed.post.ok, false)
  assert.equal(attackerAuthedHits, 0, 'independent page knowing ticket URL must never ride upstream ticket cookies')
})
