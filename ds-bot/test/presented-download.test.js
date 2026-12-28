import assert from 'node:assert/strict'
import { test } from 'node:test'
import http from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync, appendFileSync, existsSync, statSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeAttachments, fakeContext } from './fake-ctx.js'
import {
  PRESENTED_DOWNLOAD_PATH,
  PRESENTED_DOWNLOAD_TICKET_RPC,
  PRESENTED_TICKET_MAX_REDEMPTIONS,
  PRESENTED_TICKET_TTL_MS,
  authorityAuthCookieNames,
  buildPresentedContentDisposition,
  createPresentedDownloads,
  normalizeAuthority,
} from '../src/host/presented-download.js'
import { BROWSER_ALLOWED } from '../src/shared/browser-endpoints.js'
import { isTeamEndpoint } from '../src/shared/remote-endpoints.js'
import { remoteAccessError } from '../src/host/phone.js'

// Isolated in-memory Bot runtime + a real loopback HTTP server that mirrors DSH's
// Connection boundary (Host/Origin/Sec-Fetch-Site trust fence + owner cookie auth before
// any exact Fetch route runs, `http://dsh.internal` bridge URL, abort on disconnect).
// Uses only a temp `home` directory; never touches ~/.dsh or a live instance.
async function setupHost(t, { mountPrefix = '' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-home-'))
  const ctx = fakeContext({ services: { attachments: fakeAttachments() } })
  const history = {}
  const workspaces = new Map()
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const workspace = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(workspace.id, workspace)
        return workspace
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's-created' }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId, seq: (history[sessionId]?.at(-1)?.seq ?? 0) + 1 } } }),
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async ({ address, beforeSeq, throughSeq, maxMessages }) => {
        const all = (history[address.sessionId] ?? []).filter(event => (
          (throughSeq === undefined || event.seq <= throughSeq) && (beforeSeq === undefined || event.seq < beforeSeq)
        ))
        const events = maxMessages === undefined ? all : all.slice(-maxMessages)
        return { records: events.map(event => ({ event })), hasMore: events.length < all.length }
      },
    },
    sessionTitle: { rename: async () => {} },
    sessions: { get: id => ({ id, seq: (history[id]?.at(-1)?.seq ?? 0) + 1 }), flush: async () => true },
  })
  const routes = {}
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    routes[options.path] = options
    return register(options)
  }
  const rt = createRuntime(ctx, { home, github: false })

  const sessionsCookie = new Set(['dsh_sess=alpha', 'dsh_sess=beta'])
  let baseOrigin = ''
  const expectedAuthority = () => new URL(baseOrigin).host

  const server = http.createServer(async (req, res) => {
    try {
      const rawPath = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      if (!rawPath.startsWith(`${mountPrefix}/api/bot`)) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      const pathname = rawPath.slice(mountPrefix.length)
      // Mirror DSH `isTrustedApiRequest` (Host fence, cross-site and Origin fences).
      const host = String(req.headers.host ?? '')
      const origin = req.headers.origin
      const authorityOk = host.toLowerCase() === expectedAuthority()
        && req.headers['sec-fetch-site'] !== 'cross-site'
        && (origin === undefined || (() => { try { return new URL(origin).host.toLowerCase() === expectedAuthority() } catch { return false } })())
      if (!authorityOk) {
        res.writeHead(403, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
        res.end('forbidden')
        return
      }
      // Mirror DSH `auth: 'required'` cookie admission before `connection.fetch` routes.
      const cookie = String(req.headers.cookie ?? '')
      if (![...sessionsCookie].some(pair => cookie.split(';').map(s => s.trim()).includes(pair))) {
        res.writeHead(401, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
        res.end('unauthorized')
        return
      }
      const route = routes[pathname]
      if (route === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      const abort = new AbortController()
      res.on('close', () => { if (!res.writableEnded) abort.abort() })
      const bridgeUrl = new URL(req.url ?? '/', 'http://dsh.internal')
      const chunks = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === 'string'))
      const response = await route.fetch(new Request(bridgeUrl, {
        method: req.method,
        headers,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
        signal: abort.signal,
      }))
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
      if (response.body !== null) {
        for await (const chunk of response.body) {
          if (abort.signal.aborted) break
          if (!res.write(Buffer.from(chunk)) && !res.destroyed) {
            await new Promise((resolve) => {
              const done = () => { res.off('drain', done); res.off('close', done); resolve() }
              res.once('drain', done)
              res.once('close', done)
            })
          }
        }
      }
      res.end()
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseOrigin = `http://127.0.0.1:${server.address().port}`
  const origin = baseOrigin

  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(resolve))
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const postRpc = async (endpoint, payload, { cookie = 'dsh_sess=alpha', origin: originHeader = origin } = {}) => {
    const response = await fetch(`${origin}${mountPrefix}/api/bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...(originHeader !== undefined ? { origin: originHeader } : {}) },
      body: JSON.stringify({ endpoint, payload }),
    })
    return { status: response.status, body: await response.json().catch(() => undefined), headers: response.headers }
  }
  const issueTicket = async (coords, options = {}) => postRpc(PRESENTED_DOWNLOAD_TICKET_RPC, coords, options)
  const getTicketUrl = ticket => `${origin}${mountPrefix}${PRESENTED_DOWNLOAD_PATH}?ticket=${encodeURIComponent(ticket)}`
  const getDownload = async (ticket, { cookie = 'dsh_sess=alpha', headers = {} } = {}) => fetch(getTicketUrl(ticket), {
    headers: { ...(cookie ? { cookie } : {}), ...headers },
  })

  // Two owned parts for the chief Bot so same-seq disambiguation and cross-part refusal are testable.
  const chief = (await postRpc('state', {})).body.value.mainBotId
  const state = (await postRpc('state', {})).body.value
  const part1 = state.bots.find(bot => bot.id === chief).sessionId
  const part2 = 's-pdl-part-2'
  rt.state.bots[chief].segments = [{ sessionId: part1, endedAt: 10 }]
  rt.state.bots[chief].sessionId = part2
  rt.chatOwners.set(part2, chief)
  rt.pastOwners.set(part1, { botId: chief })

  return { ctx, rt, routes, history, origin, mountPrefix, part1, part2, chief, postRpc, issueTicket, getTicketUrl, getDownload }
}

test('presented-download RPC and GET route register on ctx.connection.fetch and stay off remote/browser allowlists', async (t) => {
  const h = await setupHost(t)
  assert.ok(h.routes['/api/bot'])
  const downloadRoute = h.routes[PRESENTED_DOWNLOAD_PATH]
  assert.ok(downloadRoute, 'GET presented-download route must be registered via ctx.connection.fetch')
  assert.deepEqual([...downloadRoute.methods], ['GET'])
  assert.equal(downloadRoute.requestBody, 'buffered')

  const ticketRpc = h.rt.channelRoutes().find(entry => entry.endpoint === PRESENTED_DOWNLOAD_TICKET_RPC)
  assert.deepEqual(ticketRpc, { endpoint: PRESENTED_DOWNLOAD_TICKET_RPC, domain: 'presented-download', kind: 'registered', readOnly: true })
  assert.equal(isTeamEndpoint(PRESENTED_DOWNLOAD_TICKET_RPC), false)
  assert.equal(BROWSER_ALLOWED.has(PRESENTED_DOWNLOAD_TICKET_RPC), false)
  assert.equal(remoteAccessError({ deviceId: 'phone-1', kind: 'phone' }, PRESENTED_DOWNLOAD_TICKET_RPC)?.code, 'bot/refused')
  assert.equal(remoteAccessError({ deviceId: 'browser-1', kind: 'browser' }, PRESENTED_DOWNLOAD_TICKET_RPC)?.code, 'bot/refused')
  assert.equal((await h.rt.channelCall(PRESENTED_DOWNLOAD_TICKET_RPC, { sessionId: h.part1, seq: 1, index: 0 }, undefined, true)).error.code, 'bot/refused')
})

test('real HTTP E2E: downloads HTML and GIF with exact bytes, safe attachment headers, and mount prefix', async (t) => {
  const h = await setupHost(t, { mountPrefix: '/mounted/dsh' })
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-files-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const htmlBytes = Buffer.from('<!doctype html><script>window.top.pwned=1</script><p>hi</p>', 'utf8')
  const gifBytes = Buffer.from('47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b', 'hex')
  // Include header injection attempts, quotes, and non-ASCII in the presented display name.
  const displayName = '报告\r\nX-Evil: 1"; drop.html'
  const htmlPath = join(dir, 'report.html')
  const gifPath = join(dir, 'pelican.gif')
  writeFileSync(htmlPath, htmlBytes)
  writeFileSync(gifPath, gifBytes)
  h.history[h.part1] = [{
    seq: 10, type: 'deliverables/presented',
    data: { turn: 1, files: [{ path: htmlPath, name: displayName }, { path: gifPath }] },
  }]

  for (const [index, expectedBytes, expectedNamePart] of [[0, htmlBytes, "UTF-8''"], [1, gifBytes, 'pelican.gif']]) {
    const issued = await h.issueTicket({ sessionId: h.part1, seq: 10, index })
    assert.equal(issued.status, 200)
    assert.equal(issued.body.ok, true, JSON.stringify(issued.body))
    const ticket = issued.body.value.ticket
    assert.match(ticket, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(issued.body.value.ticket.includes(h.origin), false)

    // Range requests must be ignored: full 200 attachment, never partial or inline.
    const res = await h.getDownload(ticket, { headers: { range: 'bytes=0-4' } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'application/octet-stream')
    const disposition = res.headers.get('content-disposition')
    assert.match(disposition, /^attachment; filename="[^"]+"; filename\*=UTF-8''/)
    assert.ok(disposition.includes(expectedNamePart))
    assert.equal(disposition.includes('\r') || disposition.includes('\n'), false, 'no CR/LF header injection')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(res.headers.get('accept-ranges'), null)
    assert.equal(res.headers.get('content-range'), null)
    assert.equal(Number(res.headers.get('content-length')), expectedBytes.length)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), expectedBytes)
  }
})

test('real HTTP E2E: DSH cookie auth fence runs before route, ticket binds to issuing cookie and authority', async (t) => {
  const h = await setupHost(t)
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-auth-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const filePath = join(dir, 'data.bin')
  writeFileSync(filePath, Buffer.from('authenticated bytes'))
  h.history[h.part1] = [{ seq: 4, type: 'deliverables/presented', data: { turn: 1, files: [{ path: filePath }] } }]

  const { body } = await h.issueTicket({ sessionId: h.part1, seq: 4, index: 0 })
  const ticket = body.value.ticket

  // 1. No session cookie: rejected by auth fence (401); ticket is NOT consumed by the fence refusal.
  const noAuth = await h.getDownload(ticket, { cookie: null })
  assert.equal(noAuth.status, 401)
  // Cross-site marker and cross-origin Origin are refused (fence or route) before bytes.
  assert.notEqual((await h.getDownload(ticket, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 200)
  assert.notEqual((await h.getDownload(ticket, { headers: { origin: 'https://evil.example' } })).status, 200)

  // 2. A different authenticated browser session cookie is refused by ticket binding (403)
  //    AND consumes the ticket so it cannot be retried.
  const wrongCookie = await h.getDownload(ticket, { cookie: 'dsh_sess=beta' })
  assert.equal(wrongCookie.status, 403)
  assert.equal((await h.getDownload(ticket, { cookie: 'dsh_sess=alpha' })).status, 404)

  // 3. Wrong authority (Host header) is refused even with valid cookie and ticket.
  const { body: second } = await h.issueTicket({ sessionId: h.part1, seq: 4, index: 0 })
  const wrongHost = await fetch(`http://localhost:${new URL(h.origin).port}${PRESENTED_DOWNLOAD_PATH}?ticket=${second.value.ticket}`, {
    headers: { cookie: 'dsh_sess=alpha' },
  }).catch(() => ({ status: 0 }))
  // `localhost` authority differs from bound `127.0.0.1` authority (or is DNS-rebound-refused).
  assert.notEqual(wrongHost.status, 200)
})

test('tickets support 2-GET WebView DownloadListener handoff (including 0-byte), cap concurrent bursts, and expire after TTL or capacity eviction', async (t) => {
  const h = await setupHost(t)
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-replay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const filePath = join(dir, 'handoff.txt')
  const emptyPath = join(dir, 'empty.txt')
  writeFileSync(filePath, 'handoff bytes')
  writeFileSync(emptyPath, '')
  h.history[h.part1] = [{
    seq: 8,
    type: 'deliverables/presented',
    data: { turn: 1, files: [{ path: filePath }, { path: emptyPath }] },
  }]
  const coords = { sessionId: h.part1, seq: 8, index: 0 }

  // 1. Sequential WebView DownloadListener handoff: GET #1 inspects headers and aborts,
  //    GET #2 streams full bytes, GET #3 is rejected with 404.
  const { body: webviewIssued } = await h.issueTicket(coords)
  const webviewTicket = webviewIssued.value.ticket
  const probeRes = await h.getDownload(webviewTicket)
  assert.equal(probeRes.status, 200)
  assert.match(probeRes.headers.get('content-disposition'), /^attachment; filename="handoff\.txt"/)
  assert.equal(Number(probeRes.headers.get('content-length')), 13)
  await probeRes.body?.cancel().catch(() => {})
  const handoffRes = await h.getDownload(webviewTicket)
  assert.equal(handoffRes.status, 200)
  assert.equal(await handoffRes.text(), 'handoff bytes')
  assert.equal((await h.getDownload(webviewTicket)).status, 404)

  // 2. 0-byte deliverable also survives WebView header probe + DownloadManager GET #2, then 404s on GET #3.
  const { body: emptyIssued } = await h.issueTicket({ sessionId: h.part1, seq: 8, index: 1 })
  const emptyTicket = emptyIssued.value.ticket
  const empty1 = await h.getDownload(emptyTicket)
  assert.equal(empty1.status, 200)
  assert.equal(Number(empty1.headers.get('content-length')), 0)
  assert.equal(await empty1.text(), '')
  const empty2 = await h.getDownload(emptyTicket)
  assert.equal(empty2.status, 200)
  assert.equal(await empty2.text(), '')
  assert.equal((await h.getDownload(emptyTicket)).status, 404)

  // 3. Concurrent burst of 3 parallel GETs never exceeds PRESENTED_TICKET_MAX_REDEMPTIONS (2).
  assert.equal(PRESENTED_TICKET_MAX_REDEMPTIONS, 2)
  const { body: burstIssued } = await h.issueTicket(coords)
  const burstTicket = burstIssued.value.ticket
  const [b1, b2, b3] = await Promise.all([h.getDownload(burstTicket), h.getDownload(burstTicket), h.getDownload(burstTicket)])
  assert.deepEqual([b1.status, b2.status, b3.status].sort(), [200, 200, 404])
  await Promise.all([b1, b2, b3].map(res => res.text()))
  assert.equal((await h.getDownload(burstTicket)).status, 404)

  // 4. File mutation between GET #1 and GET #2 returns 409 on GET #2 and burns the ticket.
  const mutPath = join(dir, 'mut-between.txt')
  writeFileSync(mutPath, 'v1')
  h.history[h.part1].push({ seq: 9, type: 'deliverables/presented', data: { turn: 2, files: [{ path: mutPath }] } })
  const { body: mutIssued } = await h.issueTicket({ sessionId: h.part1, seq: 9, index: 0 })
  const mut1 = await h.getDownload(mutIssued.value.ticket)
  assert.equal(mut1.status, 200)
  assert.equal(await mut1.text(), 'v1')
  appendFileSync(mutPath, '-changed')
  assert.equal((await h.getDownload(mutIssued.value.ticket)).status, 409)
  assert.equal((await h.getDownload(mutIssued.value.ticket)).status, 404)

  // Malformed tickets are refused without touching any session.
  assert.equal((await h.getDownload('not-a-ticket')).status, 404)

  // Deterministic clock tests on isolated ticket store (60s TTL + capacity bound).
  let clock = 1_000_000
  const store = createPresentedDownloads({
    resolvePresentedFile: async () => ({ path: filePath, name: 'handoff.txt', size: 13, version: 'v' }),
  }, { now: () => clock })
  const head = { host: '127.0.0.1:3000', cookie: 'dsh_sess=alpha' }
  const ttlOne = await store.issueTicket(coords, { requestHost: '127.0.0.1:3000', requestCookie: 'dsh_sess=alpha' })
  clock += PRESENTED_TICKET_TTL_MS + 1
  const expired = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${ttlOne.ticket}`, { headers: head }))
  assert.equal(expired.status, 404)

  const tiny = createPresentedDownloads({
    resolvePresentedFile: async () => ({ path: filePath, name: 'handoff.txt', size: 13, version: 'v' }),
  }, { maxTickets: 2 })
  const a = await tiny.issueTicket(coords, { requestHost: '127.0.0.1:3000', requestCookie: 'dsh_sess=alpha' })
  await tiny.issueTicket(coords, { requestHost: '127.0.0.1:3000', requestCookie: 'dsh_sess=alpha' })
  await tiny.issueTicket(coords, { requestHost: '127.0.0.1:3000', requestCookie: 'dsh_sess=alpha' })
  assert.equal(tiny.size(), 2, 'store respects maxTickets bound')
  assert.equal((await tiny.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${a.ticket}`, { headers: head }))).status, 404)
})

test('cookie fingerprint binds only to the current authority dsh-auth cookie and ignores sibling-port or unrelated cookie churn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-cookie-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const filePath = join(dir, 'cookie.txt')
  writeFileSync(filePath, 'cookie bytes')
  const store = createPresentedDownloads({
    resolvePresentedFile: async () => {
      const info = statSync(filePath)
      return { path: realpathSync(filePath), name: 'cookie.txt', size: info.size, version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` }
    },
  })
  const head = (cookie, host = '127.0.0.1:3000') => ({ host, cookie })
  const coords = { sessionId: 's1', seq: 1, index: 0 }

  // 1. Real DSH authority-hashed cookies on two sibling localhost ports:
  //    port 4000 rotating or clearing its dsh-auth-* cookie must NOT reject port 3000's ticket.
  const [port3000HttpCookie] = [...authorityAuthCookieNames('127.0.0.1:3000')]
  const [port4000HttpCookie] = [...authorityAuthCookieNames('127.0.0.1:4000')]
  assert.notEqual(port3000HttpCookie, port4000HttpCookie)
  const multiPort = await store.issueTicket(coords, {
    requestHost: '127.0.0.1:3000',
    requestCookie: `${port3000HttpCookie}=tok3000; ${port4000HttpCookie}=tok4000; theme=dark`,
  })
  const siblingRotated = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${multiPort.ticket}`, {
    headers: head(`${port3000HttpCookie}=tok3000; ${port4000HttpCookie}=tok4000-rotated; theme=light`),
  }))
  assert.equal(siblingRotated.status, 200)
  assert.equal(await siblingRotated.text(), 'cookie bytes')
  // Clearing the sibling port's cookie completely also succeeds on handoff GET #2.
  const siblingCleared = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${multiPort.ticket}`, {
    headers: head(`${port3000HttpCookie}=tok3000`),
  }))
  assert.equal(siblingCleared.status, 200)
  assert.equal(await siblingCleared.text(), 'cookie bytes')

  // Rotating or removing THIS authority's cookie fails with 403 and immediately burns the ticket.
  const ownRotatedTicket = await store.issueTicket(coords, {
    requestHost: '127.0.0.1:3000',
    requestCookie: `${port3000HttpCookie}=tok3000; ${port4000HttpCookie}=tok4000`,
  })
  assert.equal((await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${ownRotatedTicket.ticket}`, {
    headers: head(`${port3000HttpCookie}=tok3000-new; ${port4000HttpCookie}=tok4000`),
  }))).status, 403)
  assert.equal((await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${ownRotatedTicket.ticket}`, {
    headers: head(`${port3000HttpCookie}=tok3000; ${port4000HttpCookie}=tok4000`),
  }))).status, 404)

  // 2. HTTPS reverse proxy (Host: example.com:443) matches the https://example.com cookie hash
  //    and ignores a sibling port's HTTPS cookie (example.com:8443).
  const https443Names = [...authorityAuthCookieNames('example.com:443')]
  const https443Cookie = https443Names[1]
  const https8443Cookie = [...authorityAuthCookieNames('example.com:8443')][1]
  const httpsTicket = await store.issueTicket(coords, {
    requestHost: 'example.com:443',
    requestCookie: `${https443Cookie}=tls-tok; ${https8443Cookie}=other-tls`,
  })
  const httpsOk = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${httpsTicket.ticket}`, {
    headers: head(`${https443Cookie}=tls-tok; ${https8443Cookie}=other-tls-2`, 'example.com:443'),
  }))
  assert.equal(httpsOk.status, 200)
  assert.equal(await httpsOk.text(), 'cookie bytes')

  // 3. When this authority has no auth cookie (only empty or sibling-port cookies), unrelated
  //    cookie churn still succeeds, while an auth cookie newly appearing for this authority fails.
  const noAuthTicket = await store.issueTicket(coords, {
    requestHost: '127.0.0.1:3000',
    requestCookie: `${port4000HttpCookie}=tok4000`,
  })
  const noAuthChurn = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${noAuthTicket.ticket}`, {
    headers: head(`${port4000HttpCookie}=tok4000-v2; theme=light`),
  }))
  assert.equal(noAuthChurn.status, 200)
  assert.equal(await noAuthChurn.text(), 'cookie bytes')
  const noAuthSurprise = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${noAuthTicket.ticket}`, {
    headers: head(`${port3000HttpCookie}=unexpected`),
  }))
  assert.equal(noAuthSurprise.status, 403)

  // 4. Legacy/non-hashed dsh-auth-* cookies still ignore unrelated cookie churn and reject rotation.
  const first = await store.issueTicket(coords, { requestHost: '127.0.0.1:3000', requestCookie: 'dsh-auth-abc=tok1; theme=dark' })
  const churned = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${first.ticket}`, {
    headers: head('theme=light; dsh-auth-abc=tok1; analytics=xyz'),
  }))
  assert.equal(churned.status, 200)
  assert.equal(await churned.text(), 'cookie bytes')

  const second = await store.issueTicket(coords, { requestHost: '127.0.0.1:3000', requestCookie: 'dsh-auth-abc=tok1' })
  assert.equal((await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${second.ticket}`, {
    headers: head('dsh-auth-abc=tok2'),
  }))).status, 403)
  assert.equal((await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${second.ticket}`, {
    headers: head('dsh-auth-abc=tok1'),
  }))).status, 404)
})

test('RPC refuses invalid shapes, extra path/attachmentId fields, cross-part/wrong seq/wrong index, remote, and private/data paths', async (t) => {
  const h = await setupHost(t)
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-scope-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const p1 = join(dir, 'one.txt')
  const p2 = join(dir, 'two.txt')
  writeFileSync(p1, 'one')
  writeFileSync(p2, 'two')
  h.history[h.part1] = [{ seq: 5, type: 'deliverables/presented', data: { turn: 1, files: [{ path: p1 }] } }]
  h.history[h.part2] = [{ seq: 5, type: 'deliverables/presented', data: { turn: 1, files: [{ path: p2 }] } }]

  const wrongPart = await h.issueTicket({ sessionId: h.part1, seq: 5, index: 1 })
  assert.equal(wrongPart.body.ok, false)
  assert.equal(wrongPart.body.error.code, 'bot/not-found')
  assert.equal((await h.issueTicket({ sessionId: h.part2, seq: 99, index: 0 })).body.ok, false)
  assert.equal((await h.issueTicket({ sessionId: h.part1, seq: 6, index: 0 })).body.ok, false)
  assert.equal((await h.issueTicket({ sessionId: 's-not-owned', seq: 5, index: 0 })).body.ok, false)

  for (const payload of [
    { sessionId: h.part1, seq: 5 },
    { sessionId: h.part1, seq: 5, index: -1 },
    { sessionId: h.part1, seq: 5.5, index: 0 },
    { sessionId: h.part1, seq: '5', index: 0 },
    { sessionId: h.part1, seq: 5, index: 0, path: p2 },
    { sessionId: h.part1, seq: 5, index: 0, attachmentId: 'sha256:x' },
    null,
  ]) {
    const res = await h.issueTicket(payload)
    assert.equal(res.body.ok, false, JSON.stringify(payload))
    assert.equal(res.body.error.code, 'bot/invalid')
  }
  // Path-like sessionId strings match no owned session and never mint a ticket.
  const traversalSession = await h.issueTicket({ sessionId: `../${h.part1}`, seq: 5, index: 0 })
  assert.equal(traversalSession.body.ok, false)
  assert.equal(traversalSession.body.error.code, 'bot/not-found')

  // Cross-part isolation: same seq in part2 resolves part2's own file, never part1's.
  const fromPart2 = await h.issueTicket({ sessionId: h.part2, seq: 5, index: 0 })
  assert.equal(fromPart2.body.ok, true)
  const res = await h.getDownload(fromPart2.body.value.ticket)
  assert.equal(await res.text(), 'two')

  // Protected data root and other/private Bot folders are refused by the real guards
  // on a canonical owned Session (not merely rejected by session ownership).
  const dataFile = join(h.rt.home, 'state.json')
  const secretDir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-priv-'))
  const otherSecretDir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-other-priv-'))
  t.after(() => {
    rmSync(secretDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(otherSecretDir, { recursive: true, force: true, maxRetries: 5 })
  })
  const privateFile = join(secretDir, 'secret.txt')
  const otherPrivateFile = join(otherSecretDir, 'other-secret.txt')
  writeFileSync(privateFile, 'private')
  writeFileSync(otherPrivateFile, 'other private')
  const privateBotId = h.chief
  const otherPrivateBotId = 's-pdl-other-private-bot'
  const prevWork = h.rt.state.bots[privateBotId].workDir
  const prevPrivate = h.rt.state.bots[privateBotId].private
  const prevSegments = h.rt.state.bots[privateBotId].segments
  h.rt.state.bots[privateBotId].private = true
  h.rt.state.bots[privateBotId].workDir = secretDir
  h.rt.state.bots[otherPrivateBotId] = { id: otherPrivateBotId, name: 'Other Private', private: true, workDir: otherSecretDir }
  t.after(() => {
    h.rt.state.bots[privateBotId].workDir = prevWork
    h.rt.state.bots[privateBotId].private = prevPrivate
    h.rt.state.bots[privateBotId].segments = prevSegments
    delete h.rt.state.bots[otherPrivateBotId]
  })

  const inDataSpy = h.rt.inData
  const privateSpy = h.rt.isPrivatePathBlocked
  let inDataCalls = 0
  let privateCalls = 0
  h.rt.inData = async (...args) => { inDataCalls += 1; return inDataSpy(...args) }
  h.rt.isPrivatePathBlocked = async (...args) => { privateCalls += 1; return privateSpy(...args) }
  t.after(() => { h.rt.inData = inDataSpy; h.rt.isPrivatePathBlocked = privateSpy })

  // An orphan chatOwners entry that is not a canonical part is rejected by ownership alone.
  const orphanSession = 's-pdl-orphan-session'
  h.rt.chatOwners.set(orphanSession, privateBotId)
  h.history[orphanSession] = [{ seq: 3, type: 'deliverables/presented', data: { turn: 1, files: [{ path: otherPrivateFile }] } }]
  assert.equal((await h.issueTicket({ sessionId: orphanSession, seq: 3, index: 0 })).body.ok, false)
  assert.equal(inDataCalls, 0, 'ownership refusal runs before inData')
  assert.equal(privateCalls, 0, 'ownership refusal runs before isPrivatePathBlocked')
  h.rt.chatOwners.delete(orphanSession)

  // Attach privSession as a canonical earlier part of the Bot so `owned` accepts it.
  const privSession = 's-pdl-priv-bot'
  h.rt.state.bots[privateBotId].segments = [...(prevSegments ?? []), { sessionId: privSession, endedAt: 20 }]
  h.rt.pastOwners.set(privSession, { botId: privateBotId })
  t.after(() => h.rt.pastOwners.delete(privSession))
  h.history[privSession] = [{ seq: 3, type: 'deliverables/presented', data: { turn: 1, files: [{ path: dataFile }, { path: otherPrivateFile }, { path: privateFile }] } }]

  const dataRefusal = await h.issueTicket({ sessionId: privSession, seq: 3, index: 0 })
  assert.equal(dataRefusal.body.ok, false)
  assert.equal(dataRefusal.body.error.code, 'bot/not-found')
  assert.equal(inDataCalls, 1, 'data root guard reached and refused')

  const privRefusal = await h.issueTicket({ sessionId: privSession, seq: 3, index: 1 })
  assert.equal(privRefusal.body.ok, false)
  assert.equal(privRefusal.body.error.code, 'bot/not-found')
  assert.equal(inDataCalls, 2, 'inData also checked on private folder path')
  assert.equal(privateCalls, 1, 'private path guard reached and refused cross-Bot private folder')

  // In DM the private Bot's own workDir is its own chat's folder (`self` exempt); in a
  // group task session `room` is set and even the presenter's own private workDir is closed.
  const ownDm = await h.issueTicket({ sessionId: privSession, seq: 3, index: 2 })
  assert.equal(ownDm.body.ok, true, `DM own workDir deliverable downloads: ${JSON.stringify(ownDm.body)}`)

  const groupRoom = { id: 'room-pdl-priv', sessionId: 's-pdl-room-main', members: [privateBotId], sessions: {} }
  h.rt.state.rooms[groupRoom.id] = groupRoom
  h.rt.taskOwners.set('s-pdl-group-task', { botId: privateBotId, taskId: 'task-group-pdl', roomId: groupRoom.id })
  h.rt.state.bots[privateBotId].tasks = [{
    id: 'task-group-pdl', roomId: groupRoom.id, sessionId: 's-pdl-group-task', status: 'running',
  }]
  t.after(() => {
    delete h.rt.state.rooms[groupRoom.id]
    h.rt.taskOwners.delete('s-pdl-group-task')
    delete h.rt.state.bots[privateBotId].tasks
  })
  h.history['s-pdl-group-task'] = [{ seq: 4, type: 'deliverables/presented', data: { turn: 1, files: [{ path: privateFile }] } }]
  const groupPriv = await h.issueTicket({ sessionId: 's-pdl-group-task', seq: 4, index: 0 })
  assert.equal(groupPriv.body.ok, false)
  assert.equal(privateCalls, 3, 'private path guard also reached in group task session')

  // Non-regular file (directory) presented by mistake cannot mint a ticket.
  h.history[h.part1].push({ seq: 12, type: 'deliverables/presented', data: { turn: 2, files: [{ path: dir }] } })
  assert.equal((await h.issueTicket({ sessionId: h.part1, seq: 12, index: 0 })).body.error.code, 'bot/not-found')

  // History visibility bound (throughSeq) excludes events not yet flushed to the session window.
  h.ctx.sessions.get = id => ({ id, seq: id === h.part1 ? 10 : 20 })
  assert.equal((await h.issueTicket({ sessionId: h.part1, seq: 12, index: 0 })).body.ok, false)
})

test('presented files from active and settled background task Sessions download via ticket and legacy chunks', async (t) => {
  const h = await setupHost(t)
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-task-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const activeFile = join(dir, 'active.txt')
  const settledFile = join(dir, 'settled.txt')
  const earlierTaskFile = join(dir, 'earlier-task.txt')
  writeFileSync(activeFile, 'active task deliverable')
  writeFileSync(settledFile, 'settled task deliverable')
  writeFileSync(earlierTaskFile, 'earlier task part deliverable')

  const bot = h.rt.state.bots[h.chief]
  bot.tasks = [
    {
      id: 'task-active-pdl', sessionId: 's-task-active', status: 'running', startedAt: 100,
      segments: [{ sessionId: 's-task-active-prev', endedAt: 90 }],
    },
    {
      id: 'task-done-pdl', sessionId: 's-task-done', status: 'done', startedAt: 200, endedAt: 300,
      segments: [],
    },
  ]
  // Mirror indexSessions (store.js): active task current Session in chatOwners/taskOwners,
  // task segments and settled task Sessions in pastOwners only.
  h.rt.chatOwners.set('s-task-active', h.chief)
  h.rt.taskOwners.set('s-task-active', { botId: h.chief, taskId: 'task-active-pdl' })
  h.rt.pastOwners.set('s-task-active-prev', { botId: h.chief })
  h.rt.pastOwners.set('s-task-done', { botId: h.chief })

  h.history['s-task-active'] = [{ seq: 6, type: 'deliverables/presented', data: { turn: 1, files: [{ path: activeFile }] } }]
  h.history['s-task-active-prev'] = [{ seq: 2, type: 'deliverables/presented', data: { turn: 1, files: [{ path: earlierTaskFile }] } }]
  h.history['s-task-done'] = [{ seq: 7, type: 'deliverables/presented', data: { turn: 1, files: [{ path: settledFile }] } }]

  for (const [sessionId, seq, content] of [
    ['s-task-active', 6, 'active task deliverable'],
    ['s-task-active-prev', 2, 'earlier task part deliverable'],
    ['s-task-done', 7, 'settled task deliverable'],
  ]) {
    const coords = { sessionId, seq, index: 0 }
    const issued = await h.issueTicket(coords)
    assert.equal(issued.body.ok, true, `ticket for ${sessionId}: ${JSON.stringify(issued.body)}`)
    const download = await h.getDownload(issued.body.value.ticket)
    assert.equal(download.status, 200)
    assert.equal(await download.text(), content)

    const legacy = await h.postRpc('file-download', { ...coords, offset: 0 })
    assert.equal(legacy.body.ok, true, `file-download for ${sessionId}: ${JSON.stringify(legacy.body)}`)
    assert.equal(Buffer.from(legacy.body.value.bytes, 'base64').toString('utf8'), content)
  }

  // Unrelated session is still refused.
  assert.equal((await h.issueTicket({ sessionId: 's-not-task-owned', seq: 6, index: 0 })).body.ok, false)
})

test('redeem refuses file mutation, deletion, directory swap, and symlink/junction replacement', async (t) => {
  const h = await setupHost(t)
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-toctou-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const filePath = join(dir, 'mutable.txt')
  writeFileSync(filePath, 'original content')
  h.history[h.part1] = [{ seq: 20, type: 'deliverables/presented', data: { turn: 1, files: [{ path: filePath }] } }]
  const coords = { sessionId: h.part1, seq: 20, index: 0 }

  // Mutated size/version after issue -> 409 and ticket consumed.
  const t1 = (await h.issueTicket(coords)).body.value.ticket
  appendFileSync(filePath, ' more bytes')
  assert.equal((await h.getDownload(t1)).status, 409)
  assert.equal((await h.getDownload(t1)).status, 404)

  // Deleted after issue -> 404.
  writeFileSync(filePath, 'restored')
  const t2 = (await h.issueTicket(coords)).body.value.ticket
  rmSync(filePath)
  assert.equal((await h.getDownload(t2)).status, 404)

  // Replaced with a directory -> 404.
  mkdirSync(filePath)
  const t3 = await h.issueTicket(coords)
  assert.equal(t3.body.ok, false, 'directory cannot be presented')
  rmSync(filePath, { recursive: true })
  writeFileSync(filePath, 'file again')
  assert.equal((await h.getDownload(t3.body?.value?.ticket ?? 'invalid')).status, 404)

  // Directory junction replacement (works without Windows symlink privilege):
  // ticket is issued for path through junction -> dirA, then junction repointed to dirB.
  const realA = join(dir, 'realA')
  const realB = join(dir, 'realB')
  mkdirSync(realA)
  mkdirSync(realB)
  writeFileSync(join(realA, 'page.html'), 'content A')
  writeFileSync(join(realB, 'page.html'), 'content B secret')
  const junctionPath = join(dir, 'junc')
  symlinkSync(realA, junctionPath, 'junction')
  const viaJunction = join(junctionPath, 'page.html')
  h.history[h.part1].push({ seq: 21, type: 'deliverables/presented', data: { turn: 1, files: [{ path: viaJunction }] } })
  const jt = (await h.issueTicket({ sessionId: h.part1, seq: 21, index: 0 })).body.value.ticket
  unlinkSync(junctionPath)
  symlinkSync(realB, junctionPath, 'junction')
  const swapped = await h.getDownload(jt)
  assert.notEqual(swapped.status, 200)
  assert.equal((await h.getDownload(jt)).status, 404)

  // Leaf symlink replacement where the OS permits symlink creation.
  const secret = join(dir, 'secret-target.html')
  writeFileSync(secret, 'secret target')
  const leafLink = join(dir, 'leaf-link.html')
  try {
    symlinkSync(secret, leafLink, 'file')
  } catch (error) {
    t.diagnostic(`leaf file symlink skipped (${error.code}); junction replacement already verified`)
  }
  if (existsSync(leafLink)) {
    writeFileSync(filePath, 'safe leaf')
    // Present real file then swap it to a symlink pointing to a protected data file.
    const linkTargetFile = join(dir, 'swap-leaf.html')
    writeFileSync(linkTargetFile, 'original leaf')
    h.history[h.part1].push({ seq: 22, type: 'deliverables/presented', data: { turn: 1, files: [{ path: linkTargetFile }] } })
    const lt = (await h.issueTicket({ sessionId: h.part1, seq: 22, index: 0 })).body.value.ticket
    unlinkSync(linkTargetFile)
    symlinkSync(secret, linkTargetFile, 'file')
    assert.notEqual((await h.getDownload(lt)).status, 200)
    unlinkSync(leafLink)
  }
})

test('streaming download closes its file handle on cancel and on request abort (disconnect)', async (t) => {
  const h = await setupHost(t)
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-handle-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const downloadAndClose = async (seq, mode) => {
    const filePath = join(dir, `big-${seq}.bin`)
    writeFileSync(filePath, Buffer.alloc(3 * 1024 * 1024, seq))
    h.history[h.part1] = [...(h.history[h.part1] ?? []), { seq, type: 'deliverables/presented', data: { turn: seq, files: [{ path: filePath }] } }]
    const issued = await h.issueTicket({ sessionId: h.part1, seq, index: 0 })
    const ticket = issued.body.value.ticket
    assert.ok(ticket)
    const res = await h.getDownload(ticket)
    assert.equal(res.status, 200)
    const reader = res.body.getReader()
    const first = await reader.read()
    assert.equal(first.done, false)
    assert.ok(first.value.byteLength > 0)
    if (mode === 'cancel') {
      await reader.cancel()
    } else {
      // Simulate http-bridge disconnect abort without consuming the rest of the stream.
      await res.body.cancel().catch(() => {})
    }
    // On Windows an open FileHandle keeps the file locked against unlink; retry briefly for close I/O.
    let removed = false
    for (let attempt = 0; attempt < 50 && !removed; attempt++) {
      try { rmSync(filePath); removed = true } catch { await new Promise(resolve => setTimeout(resolve, 20)) }
    }
    assert.equal(removed && !existsSync(filePath), true, `handle must be released after ${mode}`)
  }
  await downloadAndClose(30, 'cancel')

  // Direct abort (mirrors http-bridge's ServerResponse 'close' abort signal).
  const filePath = join(dir, 'abort.bin')
  writeFileSync(filePath, Buffer.alloc(2 * 1024 * 1024, 7))
  h.history[h.part1].push({ seq: 32, type: 'deliverables/presented', data: { turn: 1, files: [{ path: filePath }] } })
  const issued = await h.issueTicket({ sessionId: h.part1, seq: 32, index: 0 })
  const ticket = issued.body.value.ticket
  const route = h.routes[PRESENTED_DOWNLOAD_PATH]
  assert.ok(ticket)
  const ac2 = new AbortController()
  const issued2 = await h.issueTicket({ sessionId: h.part1, seq: 32, index: 0 })
  const res2 = await route.fetch(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${issued2.body.value.ticket}`, {
    headers: { host: new URL(h.origin).host, cookie: 'dsh_sess=alpha' },
    signal: ac2.signal,
  }))
  assert.equal(res2.status, 200)
  const reader2 = res2.body.getReader()
  await reader2.read()
  ac2.abort()
  const tickWait = ms => new Promise(resolve => setTimeout(resolve, ms))
  let removed = false
  for (let attempt = 0; attempt < 50 && !removed; attempt++) {
    try { rmSync(filePath); removed = true } catch { await tickWait(20) }
  }
  assert.equal(removed && !existsSync(filePath), true, 'abort signal must close the open handle')
})

test('presented lookup fails closed when canonical path resolution is missing, empty, or throws', async (t) => {
  const h = await setupHost(t)
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-real-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const filePath = join(dir, 'real.txt')
  writeFileSync(filePath, 'real bytes')
  h.history[h.part1] = [{ seq: 40, type: 'deliverables/presented', data: { turn: 1, files: [{ path: filePath }] } }]
  const coords = { sessionId: h.part1, seq: 40, index: 0 }

  assert.equal((await h.issueTicket(coords)).body.ok, true, 'normal canonical resolution succeeds')
  const originalReal = h.rt.real
  t.after(() => { h.rt.real = originalReal })

  for (const badReal of [
    async () => undefined,
    async () => '',
    async () => { throw new Error('realpath EACCES') },
    undefined,
  ]) {
    h.rt.real = badReal
    const ticketRes = await h.issueTicket(coords)
    assert.equal(ticketRes.body.ok, false)
    assert.equal(ticketRes.body.error.code, 'bot/not-found')
    assert.equal(ticketRes.body.error.message, 'This file is no longer available')
    const legacyDl = await h.postRpc('file-download', { ...coords, offset: 0 })
    assert.equal(legacyDl.body.ok, false)
    assert.equal(legacyDl.body.error.code, 'bot/not-found')
  }

  h.rt.real = originalReal
  assert.equal((await h.issueTicket(coords)).body.ok, true)
})

test('pure helpers: Content-Disposition RFC 5987 safety and authority normalization', () => {
  const disposition = buildPresentedContentDisposition('../bad/name\r\nX-Test: "q"; é中\'*().gif')
  assert.equal(disposition.includes('\r') || disposition.includes('\n'), false)
  assert.match(disposition, /^attachment; filename="[^"]+"; filename\*=UTF-8''/)
  assert.ok(!disposition.includes("filename*=UTF-8''../"))
  const loneSurrogate = buildPresentedContentDisposition(`bad\ud800name.gif`)
  assert.ok(!loneSurrogate.includes('\ud800'))
  assert.ok(loneSurrogate.endsWith("filename*=UTF-8''bad_name.gif"))

  // Valid non-BMP UTF-16 surrogate pairs (emoji, CJK Ext B) must stay intact in UTF-8 filename*.
  const emojiDisposition = buildPresentedContentDisposition('📄report-𠀀.pdf')
  const utf8Part = emojiDisposition.split("filename*=UTF-8''")[1]
  assert.equal(decodeURIComponent(utf8Part), '📄report-𠀀.pdf')
  // A surrogate pair split at the 180-code-unit cap still encodes cleanly without throwing.
  const splitPair = buildPresentedContentDisposition(`${'a'.repeat(179)}📄.pdf`)
  assert.equal(decodeURIComponent(splitPair.split("filename*=UTF-8''")[1]), `${'a'.repeat(179)}_`)

  assert.equal(normalizeAuthority('LocalHost:80'), 'localhost')
  assert.equal(normalizeAuthority('Example.COM:443', 'https:'), 'example.com')
  assert.equal(normalizeAuthority('Example.COM:443', 'http:'), 'example.com:443')
  assert.equal(normalizeAuthority('[::1]:443', 'https:'), '[::1]')
  assert.equal(normalizeAuthority('127.0.0.1:3080'), '127.0.0.1:3080')
  assert.equal(normalizeAuthority('evil.test/path'), undefined)
  assert.equal(normalizeAuthority('user@evil.test'), undefined)
  assert.equal(normalizeAuthority(''), undefined)
})

test('HTTPS reverse proxy forwarding Host: example.com:443 accepts matching https:// Origin and rejects mismatched http:// Origin', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-pdl-https443-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const filePath = join(dir, '📄report.txt')
  writeFileSync(filePath, 'https proxy bytes')
  const store = createPresentedDownloads({
    resolvePresentedFile: async () => {
      const info = statSync(filePath)
      return { path: realpathSync(filePath), name: '📄report.txt', size: info.size, version: `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` }
    },
  })
  const coords = { sessionId: 's1', seq: 1, index: 0 }

  // 1. Valid https://example.com Origin matches Host: example.com:443 and preserves emoji filename.
  const okTicket = await store.issueTicket(coords, { requestHost: 'example.com:443', requestCookie: 'dsh-auth-1=abc' })
  const okRes = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${okTicket.ticket}`, {
    headers: { host: 'example.com:443', origin: 'https://example.com', cookie: 'dsh-auth-1=abc' },
  }))
  assert.equal(okRes.status, 200)
  assert.equal(await okRes.text(), 'https proxy bytes')
  assert.equal(
    decodeURIComponent(okRes.headers.get('content-disposition').split("filename*=UTF-8''")[1]),
    '📄report.txt',
  )

  // 2. Explicit https://example.com:443 Origin also matches Host: example.com:443.
  const okExplicitPort = await store.issueTicket(coords, { requestHost: 'example.com:443', requestCookie: 'dsh-auth-1=abc' })
  const okRes2 = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${okExplicitPort.ticket}`, {
    headers: { host: 'example.com:443', origin: 'https://example.com:443', cookie: 'dsh-auth-1=abc' },
  }))
  assert.equal(okRes2.status, 200)
  assert.equal(await okRes2.text(), 'https proxy bytes')

  // 3. Mismatched http://example.com (port 80) against Host: example.com:443 is still rejected with 403.
  const badScheme = await store.issueTicket(coords, { requestHost: 'example.com:443', requestCookie: 'dsh-auth-1=abc' })
  const badRes = await store.handleDownload(new Request(`http://dsh.internal${PRESENTED_DOWNLOAD_PATH}?ticket=${badScheme.ticket}`, {
    headers: { host: 'example.com:443', origin: 'http://example.com', cookie: 'dsh-auth-1=abc' },
  }))
  assert.equal(badRes.status, 403)
})
