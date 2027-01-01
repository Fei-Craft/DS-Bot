import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as connectTcp } from 'node:net'
import { describe, test } from 'node:test'
import { createSecureContext as tlsCreateSecureContext } from 'node:tls'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { WebError } from '@deepseek-ai/dsh-web'
import {
  AUTO_FETCH_PROVIDER_ID,
  apply,
  classifyContentType,
  createAutoFetchProvider,
  createElectronBrowserFetch,
  createPlaywrightBrowserFetch,
  decoderForCharset,
  extractVisibleText,
  isFakeIpTunAddress,
  isPrivateHost,
  isPrivateIP,
  preferBrowserResult,
  resolveConfig,
  shouldFallbackToBrowser,
  sniffHtmlCharset,
  validateFetchUrl,
} from '../web-fetch.js'
import { selfSigned } from './fixtures/self-signed.mjs'

function mockResponse(body, { status = 200, headers = {} } = {}) {
  const normalized = new Headers(headers)
  if (!normalized.has('content-type') && status >= 200 && status < 300) {
    normalized.set('content-type', 'text/html; charset=utf-8')
  }
  const bytes = body instanceof Uint8Array ? body : new TextEncoder().encode(String(body ?? ''))
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes)
      controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return {
    status,
    headers: normalized,
    body: stream,
    get cancelled() { return cancelled },
  }
}

const PROXY_ENV_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
  'DS_BOT_PUBLIC_HTTP_PROXY', 'ds_bot_public_http_proxy',
  'DS_BOT_PUBLIC_HTTPS_PROXY', 'ds_bot_public_https_proxy',
]

// Real local HTTP forward proxy + installed DSH proxy policy so Tier 1 exercises its actual
// @deepseek-ai/dsh-http-proxy routing instead of a boolean test stub.
async function withMockProxyEnv(env, fn) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers })
    if (req.url === 'http://public.example/start') {
      res.writeHead(302, { location: 'http://lan-private.nip.io/admin' }).end()
      return
    }
    if (req.url === 'http://public.example/to-mixed') {
      res.writeHead(302, { location: 'http://mixed.nip.io/admin' }).end()
      return
    }
    if (req.url === 'http://corp-only.example/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html><body>Remote-DNS article</body></html>')
      return
    }
    if (req.url === 'http://public.example/ok') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html><body>Public OK</body></html>')
      return
    }
    if (req.url === 'http://wiki.corp/to-other') {
      res.writeHead(302, { location: 'http://other.corp/admin' }).end()
      return
    }
    if (req.url === 'http://wiki.corp/to-public') {
      res.writeHead(302, { location: 'http://public.example/ok' }).end()
      return
    }
    if (req.url === 'http://public.example/to-ssrf') {
      res.writeHead(302, { location: 'http://rebind.example/secret' }).end()
      return
    }
    if (req.url === 'http://rebind.example/secret') {
      res.writeHead(403, { 'x-ds-bot-proxy-block': 'ssrf' }).end('Private target refused')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<html><body>INTERNAL LAN SECRET</body></html>')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const resolvedEnv = {}
  for (const [key, value] of Object.entries(env)) {
    resolvedEnv[key] = typeof value === 'function' ? value(port) : value
  }
  const previous = new Map(PROXY_ENV_KEYS.map(key => [key, process.env[key]]))
  for (const key of PROXY_ENV_KEYS) delete process.env[key]
  Object.assign(process.env, resolvedEnv)
  let restore
  try {
    const envSnapshot = { get: name => (resolvedEnv[name] === undefined ? undefined : { value: resolvedEnv[name] }) }
    restore = await installProxyFromEnvironment(envSnapshot, () => {})
    return await fn({ port, requests })
  } finally {
    await restore?.()
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(() => resolve()))
  }
}

const publicAndPrivateLookup = async (host) => {
  if (host === 'wiki.corp') return [{ address: '10.0.0.5', family: 4 }]
  if (host === 'other.corp') return [{ address: '10.0.0.6', family: 4 }]
  if (host === 'lan-private.nip.io') return [{ address: '192.168.1.50', family: 4 }]
  if (host === 'mixed.nip.io') return [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]
  if (host === 'corp-only.example') {
    throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' })
  }
  return [{ address: '93.184.216.34', family: 4 }]
}

describe('web-fetch-auto URL validation and host classification', () => {
  test('accepts http and https URLs and rejects invalid schemes, length, and credentials', () => {
    assert.equal(validateFetchUrl('https://example.com/docs').href, 'https://example.com/docs')
    assert.equal(validateFetchUrl('http://localhost:3000/api').href, 'http://localhost:3000/api')
    assert.throws(() => validateFetchUrl(''), err => err instanceof WebError && err.code === 'WEB_INVALID_URL')
    assert.throws(() => validateFetchUrl('file:///etc/passwd'), err => err instanceof WebError && err.code === 'WEB_INVALID_URL')
    assert.throws(() => validateFetchUrl(`https://example.com/${'a'.repeat(2100)}`), err => err instanceof WebError && err.code === 'WEB_INVALID_URL')
    assert.throws(() => validateFetchUrl('https://user:pass@example.com/'), err => err instanceof WebError && err.code === 'WEB_BLOCKED_URL')
  })

  test('classifies loopback, RFC1918, link-local, CGNAT, ULA, and all IPv6 special/embedded ranges as private', () => {
    for (const host of [
      'localhost', 'sub.localhost', 'LOCALHOST.', 'printer.local', 'meta.internal',
      '127.0.0.1', '127.255.255.1', '10.0.0.1', '172.16.0.1', '172.31.255.255',
      '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
      '[::1]', '::1', '::', '0:0:0:0:0:0:0:1',
      'fc00::1', 'fd12::1', 'fe80::1', 'fec0::1',
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::7f00:1', '::ffff:0:7f00:1',
      '64:ff9b::7f00:1', '64:ff9b::169.254.169.254', '64:ff9b:1::1',
      '2002:7f00:1::1', '2002:0a00:0001::1', '2001:db8::1', '2001::1', '100::1',
    ]) {
      assert.equal(isPrivateHost(host), true, `expected private: ${host}`)
    }
    for (const host of [
      'example.com', 'www.bybit.com', '8.8.8.8', '172.32.0.1', '192.169.0.1',
      '2606:4700:4700::1111', '::ffff:8.8.8.8', '64:ff9b::8.8.8.8', '2002:0808:0808::1',
    ]) {
      assert.equal(isPrivateHost(host), false, `expected public: ${host}`)
    }
    assert.equal(isPrivateIP('127.0.0.1'), true)
    assert.equal(isPrivateIP('168.63.129.16'), true)
    assert.equal(isPrivateIP('8.8.8.8'), false)
    // Fake-IP TUN range alignment: ONLY raw 198.18.0.0/15 and 2001:2::/48 match; embedded forms & zone IDs are excluded.
    assert.equal(isFakeIpTunAddress('198.18.0.1'), true)
    assert.equal(isFakeIpTunAddress('198.19.255.254'), true)
    assert.equal(isFakeIpTunAddress('2001:2::1'), true)
    assert.equal(isFakeIpTunAddress('2001:2:0:ffff::1'), true)
    for (const nonTun of ['::ffff:198.18.0.1', '::198.18.0.1', '::ffff:0:198.18.0.1', '64:ff9b::198.18.0.1', '2002:c612::1', '2001:2::1%eth0', '2001:2:1::1']) {
      assert.equal(isFakeIpTunAddress(nonTun), false, `non-TUN address must not match isFakeIpTunAddress: ${nonTun}`)
    }
  })
})

describe('web-fetch-auto content decoding and heuristics', () => {
  test('classifies content types and sniffs HTML meta charset', () => {
    assert.equal(classifyContentType('text/html; charset=utf-8'), 'html')
    assert.equal(classifyContentType('application/xhtml+xml'), 'html')
    assert.equal(classifyContentType('application/json; charset=utf-8'), 'text')
    assert.equal(classifyContentType('application/atom+xml'), 'text')
    assert.equal(classifyContentType('text/markdown'), 'text')
    assert.equal(classifyContentType('application/pdf'), undefined)
    assert.equal(classifyContentType('image/png'), undefined)

    const metaBytes = new TextEncoder().encode('<html><head><meta charset="gb18030"></head></html>')
    assert.equal(sniffHtmlCharset(metaBytes), 'gb18030')
    const equivBytes = new TextEncoder().encode('<meta http-equiv="Content-Type" content="text/html; charset=shift_jis">')
    assert.equal(sniffHtmlCharset(equivBytes), 'shift_jis')
    assert.equal(decoderForCharset('utf-8, gbk').fatal, true)
  })

  test('detects WAF blocks, challenge pages, and empty SPA shells without false positives on normal pages', () => {
    assert.equal(shouldFallbackToBrowser({ statusCode: 403, body: { kind: 'html', content: 'Access Denied' } }).needed, true)
    assert.equal(shouldFallbackToBrowser({ statusCode: 429, body: { kind: 'html', content: 'Too many requests' } }).needed, true)
    assert.equal(shouldFallbackToBrowser({ statusCode: 503, body: { kind: 'html', content: 'Service unavailable' } }).needed, true)
    assert.equal(shouldFallbackToBrowser({ statusCode: 202, body: { kind: 'html', content: '<form id="challenge-form">verify</form>' } }).needed, true)
    assert.equal(shouldFallbackToBrowser({
      statusCode: 200,
      body: { kind: 'html', content: '<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>' },
    }).needed, true)
    assert.equal(shouldFallbackToBrowser({
      statusCode: 200,
      body: { kind: 'html', content: '<html><head><title>Help</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">{}</script></body></html>' },
    }).needed, true)

    assert.equal(shouldFallbackToBrowser({
      statusCode: 200,
      body: { kind: 'html', content: '<html><body><h1>Docs</h1><p>This is a normal article with real documentation content that needs no browser rendering at all.</p></body></html>' },
    }).needed, false)
    assert.equal(shouldFallbackToBrowser({ statusCode: 404, body: { kind: 'html', content: '<h1>Not Found</h1>' } }).needed, false)
    assert.equal(shouldFallbackToBrowser({ statusCode: 200, body: { kind: 'text', content: '{"ok":true}' } }).needed, false)
    assert.equal(extractVisibleText('<html><script>var x=1;</script><style>a{}</style><body><h1>Hello</h1><p>World</p></body></html>'), 'Hello World')
  })

  test('prefers browser result when it recovers from 403 or hydrates a SPA shell (even short), otherwise preserves Tier 1', () => {
    const blocked = { url: 'https://example.com', statusCode: 403, body: { kind: 'html', content: 'Access Denied' }, truncated: false }
    const ok = { url: 'https://example.com', statusCode: 200, body: { kind: 'html', content: '<h1>Real article content</h1>' }, truncated: false }
    assert.equal(preferBrowserResult(blocked, ok), ok)

    const spa = { url: 'https://example.com', statusCode: 200, body: { kind: 'html', content: '<div id="__next"></div><script id="__NEXT_DATA__">{}</script>' }, truncated: false }
    const shortHydrated = { url: 'https://example.com', statusCode: 200, body: { kind: 'html', content: '<main><h1>Status: OK</h1></main>' }, truncated: false }
    assert.equal(preferBrowserResult(spa, shortHydrated, 'spa-shell'), shortHydrated)

    const stillEmpty = { url: 'https://example.com', statusCode: 200, body: { kind: 'html', content: '<div></div>' }, truncated: false }
    assert.equal(preferBrowserResult(spa, stillEmpty, 'spa-shell'), spa)
  })
})

describe('createAutoFetchProvider Tier 1 & Tier 2 behavior', () => {
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]

  test('sends browser-compatible headers and follows safe cross-origin redirects', async () => {
    const seen = []
    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async (url, init) => {
        seen.push({ url: url.toString(), headers: init.headers })
        if (url.hostname === 'bybit.com') {
          return mockResponse('', { status: 301, headers: { location: 'https://www.bybit.com/en/help' } })
        }
        return mockResponse('<html><body><h1>Bybit AI Trading</h1><p>Connect and trade with natural language via OAuth subaccount.</p></body></html>')
      },
      browserFetch: async () => { throw new Error('should not invoke browser fallback on 200 static page') },
    })

    const res = await provider.fetch({ url: 'https://bybit.com/en/help' })
    assert.equal(provider.id, AUTO_FETCH_PROVIDER_ID)
    assert.equal(res.statusCode, 200)
    assert.equal(res.url, 'https://www.bybit.com/en/help')
    assert.match(res.body.content, /Bybit AI Trading/)
    assert.equal(seen.length, 2)
    assert.match(seen[0].headers['user-agent'], /Mozilla\/5\.0/)
    assert.ok(seen[0].headers['accept-language'])
  })

  test('blocks public-to-private SSRF redirects (literal IP and DNS resolution) without falling back to browser', async () => {
    let browserCalled = false
    const literalProvider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async () => mockResponse('', { status: 302, headers: { location: 'http://127.0.0.1:8797/secret' } }),
      browserFetch: async () => { browserCalled = true; return null },
    })
    await assert.rejects(
      () => literalProvider.fetch({ url: 'https://public.example.com/start' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(browserCalled, false)

    // DNS-level SSRF: public host redirects to a hostname whose DNS resolves to 127.0.0.1.
    const dnsProvider = createAutoFetchProvider({
      lookup: async (host) => host.includes('rebind')
        ? [{ address: '127.0.0.1', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }],
      fetch: async (url) => {
        if (url.hostname === 'public.example.com') {
          return mockResponse('', { status: 302, headers: { location: 'https://rebind.nip.io/admin' } })
        }
        throw new Error('fetch must not connect to DNS-resolved private target')
      },
      browserFetch: async () => { browserCalled = true; return null },
    })
    await assert.rejects(
      () => dnsProvider.fetch({ url: 'https://public.example.com/start' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(browserCalled, false)

    // Hop-1 mixed public+private DNS record is blocked pre-connect (consistent with browser tiers).
    let hop1Connected = false
    const mixedProvider = createAutoFetchProvider({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
      fetch: async () => { hop1Connected = true; return mockResponse('leaked') },
      browserFetch: async () => { browserCalled = true; return null },
    })
    await assert.rejects(
      () => mixedProvider.fetch({ url: 'https://mixed.example.com/internal' }),
      err => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
    )
    assert.equal(hop1Connected, false)
    assert.equal(browserCalled, false)

    // All-private intranet hostname stays allowed for itself and same-host same-IP redirects,
    // but DNS answers must NOT unlock redirects to other private destinations or rebinding.
    const intranetProvider = createAutoFetchProvider({
      lookup: async (host) => {
        if (host === 'wiki.corp') return [{ address: '10.0.0.5', family: 4 }]
        if (host === 'other.corp') return [{ address: '10.0.0.6', family: 4 }]
        return [{ address: '93.184.216.34', family: 4 }]
      },
      fetch: async (url) => {
        if (url.pathname === '/same-host') return mockResponse('', { status: 302, headers: { location: 'https://wiki.corp/docs' } })
        if (url.pathname === '/to-meta') return mockResponse('', { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
        if (url.pathname === '/to-other-priv') return mockResponse('', { status: 302, headers: { location: 'http://other.corp/secret' } })
        return mockResponse('<h1>Intranet Wiki</h1>')
      },
      browserFetch: async () => { browserCalled = true; return null },
    })
    const intranet = await intranetProvider.fetch({ url: 'http://wiki.corp/same-host' })
    assert.equal(intranet.statusCode, 200)
    assert.equal(intranet.url, 'https://wiki.corp/docs')
    assert.match(intranet.body.content, /Intranet Wiki/)

    await assert.rejects(
      () => intranetProvider.fetch({ url: 'http://wiki.corp/to-meta' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    await assert.rejects(
      () => intranetProvider.fetch({ url: 'http://wiki.corp/to-other-priv' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(browserCalled, false)

    // Same-host DNS rebinding from 10.0.0.5 to 127.0.0.1 on redirect is blocked.
    let rebindCount = 0
    const rebindIntranetProvider = createAutoFetchProvider({
      lookup: async () => {
        rebindCount += 1
        return [{ address: rebindCount === 1 ? '10.0.0.5' : '127.0.0.1', family: 4 }]
      },
      fetch: async (url) => {
        if (url.pathname === '/start') return mockResponse('', { status: 302, headers: { location: 'http://rebind.corp/next' } })
        throw new Error('must not connect after rebinding to loopback')
      },
    })
    await assert.rejects(
      () => rebindIntranetProvider.fetch({ url: 'http://rebind.corp/start' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )

    // Fake-IP TUN (198.18.0.0/15, 2001:2::/48): public-to-public and dual-stack (fake IPv4 +
    // public IPv6) redirects stay allowed, while literal private IPs and real private DNS remain blocked.
    const fakeIpProvider = createAutoFetchProvider({
      lookup: async (host) => {
        if (host === 'bybit.com') return [{ address: '198.18.1.71', family: 4 }, { address: '2606:4700::1111', family: 6 }]
        if (host === 'www.bybit.com') return [{ address: '198.18.1.69', family: 4 }, { address: '2606:4700::1112', family: 6 }]
        if (host === 'evil.nip.io') return [{ address: '198.18.1.70', family: 4 }, { address: '127.0.0.1', family: 4 }]
        return [{ address: '93.184.216.34', family: 4 }]
      },
      fetch: async (url) => {
        if (url.pathname === '/ok') return mockResponse('', { status: 301, headers: { location: 'https://www.bybit.com/en/' } })
        if (url.pathname === '/to-loopback') return mockResponse('', { status: 302, headers: { location: 'http://127.0.0.1:8797/' } })
        if (url.pathname === '/to-dns-loopback') return mockResponse('', { status: 302, headers: { location: 'https://evil.nip.io/' } })
        return mockResponse('<h1>Bybit OK</h1>')
      },
    })
    const fakeIpOk = await fakeIpProvider.fetch({ url: 'https://bybit.com/ok' })
    assert.equal(fakeIpOk.url, 'https://www.bybit.com/en/')
    await assert.rejects(
      () => fakeIpProvider.fetch({ url: 'https://bybit.com/to-loopback' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    await assert.rejects(
      () => fakeIpProvider.fetch({ url: 'https://bybit.com/to-dns-loopback' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
  })

  test('allows direct local/private fetches and private-to-private redirects', async () => {
    const provider = createAutoFetchProvider({
      fetch: async (url) => {
        if (url.pathname === '/old') return mockResponse('', { status: 302, headers: { location: 'http://127.0.0.1:3000/new' } })
        return mockResponse('{"ok":true}', { headers: { 'content-type': 'application/json' } })
      },
    })
    const res = await provider.fetch({ url: 'http://localhost:3000/old' })
    assert.equal(res.url, 'http://127.0.0.1:3000/new')
    assert.equal(res.body.kind, 'text')
    assert.equal(res.body.content, '{"ok":true}')
  })

  test('proxied Tier 1 uses the dsbot-public bridge proxy and blocks DNS-resolved private redirects', async () => {
    await withMockProxyEnv({
      HTTP_PROXY: port => `http://dsbot:privsecret@127.0.0.1:${port}`,
      HTTPS_PROXY: port => `http://dsbot:privsecret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTP_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTPS_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1],0.0.0.0',
    }, async ({ requests }) => {
      const provider = createAutoFetchProvider({ lookup: publicAndPrivateLookup })
      await assert.rejects(
        () => provider.fetch({ url: 'http://public.example/start' }),
        err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
      )
      assert.equal(requests.length, 1, 'redirect to DNS-resolved private target must never reach the proxy')
      const expectedAuth = `Basic ${Buffer.from('dsbot-public:pubsecret').toString('base64')}`
      assert.equal(requests[0].headers['proxy-authorization'], expectedAuth, 'public fetch must use dsbot-public credentials')

      await assert.rejects(
        () => provider.fetch({ url: 'http://public.example/to-mixed' }),
        err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
      )
      assert.equal(requests.length, 2, 'redirect to mixed public/private DNS must never reach the proxy')
    })
  })

  test('proxied Tier 1 keeps DNS-private initial intranet host on normal proxy while cross-host redirects use dsbot-public', async () => {
    await withMockProxyEnv({
      HTTP_PROXY: port => `http://dsbot:privsecret@127.0.0.1:${port}`,
      HTTPS_PROXY: port => `http://dsbot:privsecret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTP_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTPS_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1],0.0.0.0',
    }, async ({ requests }) => {
      const provider = createAutoFetchProvider({ lookup: publicAndPrivateLookup })
      const normalAuth = `Basic ${Buffer.from('dsbot:privsecret').toString('base64')}`
      const publicAuth = `Basic ${Buffer.from('dsbot-public:pubsecret').toString('base64')}`

      const intranet = await provider.fetch({ url: 'http://wiki.corp/docs' })
      assert.equal(intranet.statusCode, 200)
      assert.match(intranet.body.content, /INTERNAL LAN SECRET/)
      assert.equal(requests[0].url, 'http://wiki.corp/docs')
      assert.equal(requests[0].headers['proxy-authorization'], normalAuth, 'DNS-private initial intranet host must stay on the normal desktop proxy identity')
      assert.equal(requests[0].headers['x-ds-bot-pin-ips'], '10.0.0.5', 'desktop bridge intranet request must pass X-DS-Bot-Pin-Ips for initial private IP pinning')

      await assert.rejects(
        () => provider.fetch({ url: 'http://wiki.corp/to-other' }),
        err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
      )
      assert.equal(requests.length, 2, 'wiki.corp redirect to another private host must be blocked before sending the redirect target')
      assert.equal(requests[1].url, 'http://wiki.corp/to-other')

      const crossHost = await provider.fetch({ url: 'http://wiki.corp/to-public' })
      assert.equal(crossHost.statusCode, 200)
      assert.match(crossHost.body.content, /Public OK/)
      assert.equal(requests.length, 4)
      assert.equal(requests[2].url, 'http://wiki.corp/to-public')
      assert.equal(requests[2].headers['proxy-authorization'], normalAuth)
      assert.equal(requests[3].url, 'http://public.example/ok')
      assert.equal(requests[3].headers['proxy-authorization'], publicAuth, 'cross-host public redirect must still route through dsbot-public')
    })
  })

  test('proxied Tier 1 maps x-ds-bot-proxy-block: ssrf 403 responses to SSRF errors without browser fallback', async () => {
    await withMockProxyEnv({
      HTTP_PROXY: port => `http://dsbot:privsecret@127.0.0.1:${port}`,
      HTTPS_PROXY: port => `http://dsbot:privsecret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTP_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTPS_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1],0.0.0.0',
    }, async ({ requests }) => {
      let browserCalls = 0
      const provider = createAutoFetchProvider({
        lookup: publicAndPrivateLookup,
        browserFetch: async () => {
          browserCalls += 1
          return { url: 'https://example.com', statusCode: 200, body: { kind: 'html', content: 'should not run' }, truncated: false }
        },
      })
      const publicAuth = `Basic ${Buffer.from('dsbot-public:pubsecret').toString('base64')}`

      await assert.rejects(
        () => provider.fetch({ url: 'http://rebind.example/secret' }),
        err => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
      )
      assert.equal(requests.length, 1)
      assert.equal(requests[0].headers['proxy-authorization'], publicAuth)
      assert.equal(browserCalls, 0, 'bridge SSRF 403 on initial URL must not trigger browser fallback')

      await assert.rejects(
        () => provider.fetch({ url: 'http://public.example/to-ssrf' }),
        err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
      )
      assert.equal(requests.length, 3)
      assert.equal(requests[1].url, 'http://public.example/to-ssrf')
      assert.equal(requests[2].url, 'http://rebind.example/secret')
      assert.equal(requests[2].headers['proxy-authorization'], publicAuth)
      assert.equal(browserCalls, 0, 'bridge SSRF 403 on redirected hop must not trigger browser fallback')
    })
  })

  test('proxied Tier 1 catches HTTPS CONNECT 403 X-DS-Bot-Proxy-Block: ssrf without Tier 2 fallback and supports real TLS tunneling + intranet X-DS-Bot-Pin-Ips', async (t) => {
    const publicCert = selfSigned('public.example')
    const wikiCert = selfSigned('wiki.corp')
    const originSockets = new Set()
    const httpsOrigin = createHttpsServer({
      key: publicCert.key,
      cert: publicCert.cert,
      SNICallback(servername, cb) {
        if (servername === 'wiki.corp') {
          cb(null, tlsCreateSecureContext({ key: wikiCert.key, cert: wikiCert.cert }))
        } else {
          cb(null, tlsCreateSecureContext({ key: publicCert.key, cert: publicCert.cert }))
        }
      },
    }, (req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body><h1>HTTPS Tunnel OK</h1><p>Full static content delivered cleanly over CONNECT.</p></body></html>')
        return
      }
      if (req.url === '/to-ssrf') {
        res.writeHead(302, { location: `https://rebind.example:${originPort}/secret` })
        res.end()
        return
      }
      if (req.url === '/wiki') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><body><h1>Intranet HTTPS Wiki</h1><p>Pinned over dsbot CONNECT.</p></body></html>')
        return
      }
      if (req.url === '/spoof-origin-403') {
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8', 'x-ds-bot-proxy-block': 'ssrf' })
        res.end('<html><body>Access Denied by Remote Origin WAF</body></html>')
        return
      }
      res.writeHead(404).end('not found')
    })
    httpsOrigin.on('connection', (sock) => {
      originSockets.add(sock)
      sock.once('close', () => originSockets.delete(sock))
    })
    await new Promise((resolve, reject) => {
      httpsOrigin.once('error', reject)
      httpsOrigin.listen(0, '127.0.0.1', resolve)
    })
    const originPort = httpsOrigin.address().port
    t.after(async () => {
      for (const s of originSockets) s.destroy()
      httpsOrigin.closeAllConnections?.()
      await new Promise(resolve => httpsOrigin.close(() => resolve()))
    })

    const connectLog = []
    let wikiRebound = false
    const proxySockets = new Set()
    const connectProxy = createServer((_req, res) => res.writeHead(405).end())
    connectProxy.on('connect', (req, clientSocket, head) => {
      proxySockets.add(clientSocket)
      clientSocket.once('close', () => proxySockets.delete(clientSocket))
      clientSocket.on('error', () => clientSocket.destroy())
      connectLog.push({
        authority: req.url,
        auth: req.headers['proxy-authorization'],
        pinIps: req.headers['x-ds-bot-pin-ips'],
      })
      if (String(req.url).startsWith('rebind.example:')) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\nX-DS-Bot-Proxy-Block: ssrf\r\nConnection: close\r\n\r\n')
        return
      }
      if (String(req.url).startsWith('acl-403.example:')) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      if (String(req.url).startsWith('transient-502.example:')) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        return
      }
      if (String(req.url).startsWith('wiki.corp:') && wikiRebound) {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\nX-DS-Bot-Proxy-Block: ssrf\r\nConnection: close\r\n\r\n')
        return
      }
      const up = connectTcp({ host: '127.0.0.1', port: originPort }, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) up.write(head)
        clientSocket.pipe(up)
        up.pipe(clientSocket)
      })
      proxySockets.add(up)
      up.once('close', () => proxySockets.delete(up))
      up.on('error', () => clientSocket.destroy())
      clientSocket.on('close', () => up.destroy())
    })
    await new Promise((resolve, reject) => {
      connectProxy.once('error', reject)
      connectProxy.listen(0, '127.0.0.1', resolve)
    })
    const proxyPort = connectProxy.address().port
    const resolvedEnv = {
      HTTP_PROXY: `http://dsbot:privsecret@127.0.0.1:${proxyPort}`,
      HTTPS_PROXY: `http://dsbot:privsecret@127.0.0.1:${proxyPort}`,
      DS_BOT_PUBLIC_HTTP_PROXY: `http://dsbot-public:pubsecret@127.0.0.1:${proxyPort}`,
      DS_BOT_PUBLIC_HTTPS_PROXY: `http://dsbot-public:pubsecret@127.0.0.1:${proxyPort}`,
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1],0.0.0.0',
    }
    const previous = new Map(PROXY_ENV_KEYS.map(key => [key, process.env[key]]))
    for (const key of PROXY_ENV_KEYS) delete process.env[key]
    Object.assign(process.env, resolvedEnv)
    const restore = await installProxyFromEnvironment(
      { get: name => (resolvedEnv[name] === undefined ? undefined : { value: resolvedEnv[name] }) },
      () => {},
    )
    t.after(async () => {
      await restore?.()
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      for (const s of proxySockets) s.destroy()
      connectProxy.closeAllConnections?.()
      await new Promise(resolve => connectProxy.close(() => resolve()))
    })

    const publicAuth = `Basic ${Buffer.from('dsbot-public:pubsecret').toString('base64')}`
    const normalAuth = `Basic ${Buffer.from('dsbot:privsecret').toString('base64')}`
    let browserCalls = 0
    const provider = createAutoFetchProvider({
      lookup: publicAndPrivateLookup,
      tlsOptions: { ca: [publicCert.cert, wikiCert.cert] },
      browserFetch: async () => {
        browserCalls += 1
        return { url: 'https://fallback.example', statusCode: 200, body: { kind: 'html', content: 'should not run' }, truncated: false }
      },
    })

    // 1. Initial HTTPS CONNECT 403 + X-DS-Bot-Proxy-Block: ssrf -> WEB_BLOCKED_URL, zero Tier 2 fallback.
    await assert.rejects(
      () => provider.fetch({ url: `https://rebind.example:${originPort}/secret` }),
      err => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
    )
    assert.equal(browserCalls, 0, 'HTTPS CONNECT SSRF 403 on initial URL must never trigger Tier 2 fallback')
    assert.equal(connectLog.at(-1)?.auth, publicAuth)

    // 2. HTTPS redirect hop hitting CONNECT 403 + X-DS-Bot-Proxy-Block: ssrf -> WEB_REDIRECT_BLOCKED, zero Tier 2 fallback.
    await assert.rejects(
      () => provider.fetch({ url: `https://public.example:${originPort}/to-ssrf` }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(browserCalls, 0, 'HTTPS CONNECT SSRF 403 on redirected hop must never trigger Tier 2 fallback')

    // 3. Positive control: valid HTTPS target through dsbot-public CONNECT tunnel succeeds cleanly.
    const okRes = await provider.fetch({ url: `https://public.example:${originPort}/ok` })
    assert.equal(okRes.statusCode, 200)
    assert.match(okRes.body.content, /HTTPS Tunnel OK/)
    assert.equal(browserCalls, 0)

    // 4. Intranet HTTPS host sends X-DS-Bot-Pin-Ips on dsbot CONNECT and maps bridge 403 rebind to WEB_BLOCKED_URL.
    const wikiRes = await provider.fetch({ url: `https://wiki.corp:${originPort}/wiki` })
    assert.equal(wikiRes.statusCode, 200)
    assert.match(wikiRes.body.content, /Intranet HTTPS Wiki/)
    assert.equal(connectLog.at(-1)?.auth, normalAuth)
    assert.equal(connectLog.at(-1)?.pinIps, '10.0.0.5')

    wikiRebound = true
    await assert.rejects(
      () => provider.fetch({ url: `https://wiki.corp:${originPort}/wiki` }),
      err => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
    )
    assert.equal(browserCalls, 0, 'intranet CONNECT SSRF 403 must not fall back to Tier 2')

    // 5. Ordinary proxy CONNECT 403 WITHOUT X-DS-Bot-Proxy-Block: ssrf is NOT misclassified as SSRF.
    const nonSsrfProvider = createAutoFetchProvider({
      lookup: publicAndPrivateLookup,
      tlsOptions: { ca: [publicCert.cert] },
    }, { browserFallback: false })
    await assert.rejects(
      () => nonSsrfProvider.fetch({ url: `https://acl-403.example:${originPort}/blocked` }),
      err => err instanceof WebError && err.code === 'WEB_PROVIDER_ERROR',
    )

    // 6. Remote HTTPS origin returning 403 + spoofed X-DS-Bot-Proxy-Block: ssrf inside TLS must NOT
    //    be misclassified as a proxy SSRF block; it triggers Tier 2 browser fallback like any WAF 403.
    const spoofBrowserCalls = []
    const spoofProvider = createAutoFetchProvider({
      lookup: publicAndPrivateLookup,
      tlsOptions: { ca: [publicCert.cert] },
      browserFetch: async (req) => {
        spoofBrowserCalls.push(req)
        return { url: req.url, statusCode: 200, body: { kind: 'html', content: '<h1>Browser Bypassed Spoofed WAF 403</h1>' }, truncated: false }
      },
    })
    const spoofRes = await spoofProvider.fetch({ url: `https://public.example:${originPort}/spoof-origin-403` })
    assert.equal(spoofBrowserCalls.length, 1, 'spoofed origin HTTPS 403 must still trigger Tier 2 WAF fallback')
    assert.equal(spoofRes.statusCode, 200)
    assert.match(spoofRes.body.content, /Browser Bypassed Spoofed WAF 403/)

    // 7. Tier 1 transient local DNS failure (ENOTFOUND) + dsbot-public 502 keeps requirePublic: true
    //    monotonically when falling back to Tier 2.
    const transientBrowserCalls = []
    const transientProvider = createAutoFetchProvider({
      lookup: async () => { throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }) },
      tlsOptions: { ca: [publicCert.cert] },
      browserFetch: async (req) => {
        transientBrowserCalls.push(req)
        return { url: req.url, statusCode: 200, body: { kind: 'html', content: '<h1>Tier 2 Rescued</h1>' }, truncated: false }
      },
    })
    const transientRes = await transientProvider.fetch({ url: `https://transient-502.example:${originPort}/page` })
    assert.equal(transientRes.statusCode, 200)
    assert.equal(transientBrowserCalls.length, 1)
    assert.equal(transientBrowserCalls[0].requirePublic, true, 'Tier 1 public-bridge 502 after transient DNS failure must preserve requirePublic: true')
    assert.equal(transientBrowserCalls[0].initialPrivateIps, null)
  })

  test('Tier 1 spa-shell cross-host redirect and public WAF fallback propagate requirePublic to Tier 2 and block private rebinding', async () => {
    const spaHtml = '<html><body><div id="root"></div><script src="/app.js"></script></body></html>'
    const browserReqs = []
    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async (url) => {
        if (url.hostname === 'public.example') {
          return mockResponse('', { status: 302, headers: { location: 'http://rebind.attacker.com/app' } })
        }
        return mockResponse(spaHtml, { status: 200, headers: { 'content-type': 'text/html' } })
      },
      browserFetch: async (req) => {
        browserReqs.push(req)
        throw new WebError('redirect to private blocked', 'WEB_REDIRECT_BLOCKED')
      },
    })

    await assert.rejects(
      () => provider.fetch({ url: 'http://public.example/start' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(browserReqs.length, 1)
    assert.equal(browserReqs[0].url, 'http://rebind.attacker.com/app')
    assert.equal(browserReqs[0].requirePublic, true)
    assert.equal(browserReqs[0].redirected, true)
    assert.equal(browserReqs[0].initialPrivateIps, null)

    // Tier 2B Playwright honors requirePublic + redirected and rejects rebinding to 127.0.0.1 / 10.0.0.5
    // BEFORE launching Chromium, rather than promoting rebind.attacker.com to initialPrivateDns.
    let launchCalls = 0
    const pwFetch = createPlaywrightBrowserFetch({
      findExecutable: () => '/usr/bin/fake-chrome',
      lookup: async () => [{ address: '10.0.0.5', family: 4 }],
      loadPlaywright: async () => ({
        chromium: {
          async launch() { launchCalls += 1; throw new Error('must not launch browser') },
        },
      }),
    })
    await assert.rejects(
      () => pwFetch({ url: 'http://rebind.attacker.com/app', timeoutMs: 5000, maxBodyChars: 10000, requirePublic: true, redirected: true }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    await assert.rejects(
      () => pwFetch({ url: 'https://rebind.attacker.com/app', timeoutMs: 5000, maxBodyChars: 10000, requirePublic: true, redirected: false }),
      err => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
    )
    assert.equal(launchCalls, 0)

    // Electron IPC wrapper forwards requirePublic, redirected, and initialPrivateIps intact.
    const sent = []
    const bus = new EventEmitter()
    const electronFetch = createElectronBrowserFetch({
      send(msg, cb) {
        sent.push(msg)
        cb?.(null)
        queueMicrotask(() => bus.emit('message', {
          type: 'ds-bot:web-fetch-response',
          id: msg.id,
          code: 'WEB_REDIRECT_BLOCKED',
          error: 'blocked',
        }))
      },
      on: (ev, fn) => bus.on(ev, fn),
      off: (ev, fn) => bus.off(ev, fn),
    })
    await assert.rejects(
      () => electronFetch({
        url: 'http://rebind.attacker.com/app',
        timeoutMs: 5000,
        maxBodyChars: 10000,
        initialPrivate: false,
        requirePublic: true,
        redirected: true,
        initialPrivateIps: null,
      }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(sent[0].requirePublic, true)
    assert.equal(sent[0].redirected, true)
    assert.equal(sent[0].initialPrivateIps, null)
  })

  test('external outbound proxy still blocks DNS-resolved private targets while allowing remote-DNS fallback', async () => {
    await withMockProxyEnv({
      HTTP_PROXY: port => `http://corp:secret@127.0.0.1:${port}`,
      HTTPS_PROXY: port => `http://corp:secret@127.0.0.1:${port}`,
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1],0.0.0.0',
    }, async ({ requests }) => {
      const provider = createAutoFetchProvider({ lookup: publicAndPrivateLookup })
      await assert.rejects(
        () => provider.fetch({ url: 'http://public.example/start' }),
        err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
      )
      assert.equal(requests.length, 1, 'private redirect target must never reach an external proxy')

      // A hostname the local resolver cannot resolve stays eligible for the proxy's remote DNS (corporate proxy-only DNS).
      const remoteDns = await provider.fetch({ url: 'http://corp-only.example/page' })
      assert.equal(remoteDns.statusCode, 200)
      assert.match(remoteDns.body.content, /Remote-DNS article/)
      assert.equal(requests.length, 2)

      // External non-bridge proxies must NOT receive internal X-DS-Bot-Pin-Ips headers.
      const intranetExt = await provider.fetch({ url: 'http://wiki.corp/docs' })
      assert.equal(intranetExt.statusCode, 200)
      assert.equal(requests[2].headers['x-ds-bot-pin-ips'], undefined, 'external proxies must not receive internal X-DS-Bot-Pin-Ips header')
    })
  })

  test('proxied Tier 1 blocks mixed public/private initial DNS before contacting the proxy', async () => {
    await withMockProxyEnv({
      HTTP_PROXY: port => `http://corp:secret@127.0.0.1:${port}`,
      HTTPS_PROXY: port => `http://corp:secret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTP_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      DS_BOT_PUBLIC_HTTPS_PROXY: port => `http://dsbot-public:pubsecret@127.0.0.1:${port}`,
      NO_PROXY: 'localhost,127.0.0.1,::1,[::1],0.0.0.0',
    }, async ({ requests }) => {
      const provider = createAutoFetchProvider({ lookup: publicAndPrivateLookup })
      await assert.rejects(
        () => provider.fetch({ url: 'http://mixed.nip.io/admin' }),
        err => err instanceof WebError && err.code === 'WEB_BLOCKED_URL',
      )
      assert.equal(requests.length, 0, 'mixed public/private DNS must be blocked before proxying')
    })
  })

  test('falls back to browser on 403 WAF block using original URL (not WAF block redirect URL)', async () => {
    const browserCalls = []
    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async (url) => {
        if (url.pathname === '/ai-trading') return mockResponse('', { status: 302, headers: { location: 'https://learn.bybit.com/blocked' } })
        return mockResponse('<html><body>Access Denied by CDN WAF</body></html>', { status: 403, headers: { 'content-type': 'text/html' } })
      },
      browserFetch: async (req) => {
        browserCalls.push(req)
        return {
          url: req.url,
          statusCode: 200,
          body: { kind: 'html', content: '<html><body><h1>Bybit AI Trading</h1><p>Full article via real browser</p></body></html>' },
          truncated: false,
        }
      },
    })

    const res = await provider.fetch({ url: 'https://learn.bybit.com/ai-trading' })
    assert.equal(browserCalls.length, 1)
    assert.equal(browserCalls[0].url, 'https://learn.bybit.com/ai-trading')
    assert.equal(browserCalls[0].initialPrivate, false)
    assert.equal(res.statusCode, 200)
    assert.match(res.body.content, /Full article via real browser/)
  })

  test('propagates security and unsupported-MIME errors from Tier 2 instead of swallowing them', async () => {
    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async () => mockResponse('Access Denied', { status: 403, headers: { 'content-type': 'text/html' } }),
      browserFetch: async () => { throw new WebError('redirect blocked', 'WEB_REDIRECT_BLOCKED') },
    })
    await assert.rejects(
      () => provider.fetch({ url: 'https://example.com/a' }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )

    const pdfProvider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async () => mockResponse('Access Denied', { status: 403, headers: { 'content-type': 'text/html' } }),
      browserFetch: async () => { throw new WebError('unsupported content type "application/pdf"', 'WEB_UNSUPPORTED_CONTENT_TYPE') },
    })
    await assert.rejects(
      () => pdfProvider.fetch({ url: 'https://example.com/doc' }),
      err => err instanceof WebError && err.code === 'WEB_UNSUPPORTED_CONTENT_TYPE',
    )
  })

  test('Tier 1 httpTimeoutMs leaves room inside outer tool deadline for Tier 2 browser fallback', async () => {
    const outer = AbortSignal.timeout(400)
    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      }),
      browserFetch: async (req) => ({
        url: req.url,
        statusCode: 200,
        body: { kind: 'html', content: '<h1>Rescued before outer deadline</h1>' },
        truncated: false,
      }),
    }, { timeoutMs: 400, httpTimeoutMs: 50, browserTimeoutMs: 250 })

    const res = await provider.fetch({ url: 'https://www.bybit.com/en/' }, outer)
    assert.equal(res.statusCode, 200)
    assert.match(res.body.content, /Rescued before outer deadline/)
  })

  test('stalled local DNS times out within httpTimeoutMs and falls back to Tier 2, while caller abort still rejects WEB_ABORTED', async () => {
    const provider = createAutoFetchProvider({
      lookup: () => new Promise(() => {}),
      fetch: async () => { throw new Error('should not reach direct HTTP when DNS stalls') },
      browserFetch: async (req) => ({
        url: req.url,
        statusCode: 200,
        body: { kind: 'html', content: '<h1>Resolved via system proxy browser</h1>' },
        truncated: false,
      }),
    }, { timeoutMs: 400, httpTimeoutMs: 40, browserTimeoutMs: 250 })

    const res = await provider.fetch({ url: 'https://proxy-only.example.com/page' })
    assert.equal(res.statusCode, 200)
    assert.match(res.body.content, /Resolved via system proxy browser/)

    const ac = new AbortController()
    setTimeout(() => ac.abort(), 20)
    await assert.rejects(
      () => provider.fetch({ url: 'https://proxy-only.example.com/page' }, ac.signal),
      err => err instanceof WebError && err.code === 'WEB_ABORTED',
    )
  })

  test('keeps full timeoutMs when Playwright fallback has no Chromium binary available', async () => {
    const unavailableBrowser = createPlaywrightBrowserFetch({
      loadPlaywright: async () => { throw new Error('not installed') },
    })
    assert.equal(await unavailableBrowser.isAvailable(), false)

    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async (_url, init) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 75)
          init.signal.addEventListener('abort', () => { clearTimeout(t); reject(init.signal.reason) }, { once: true })
        })
        return mockResponse('<h1>Slow page finished past httpTimeoutMs</h1>')
      },
      browserFetch: unavailableBrowser,
    }, { timeoutMs: 250, httpTimeoutMs: 30, browserTimeoutMs: 100 })

    const res = await provider.fetch({ url: 'https://slow.example.com/doc' })
    assert.equal(res.statusCode, 200)
    assert.match(res.body.content, /Slow page finished/)
  })

  test('saturated Playwright queue: internal browser timeout preserves Tier 1 HTTP result while outer abort rejects WEB_ABORTED', async () => {
    let releaseFirst
    const pwFetch = createPlaywrightBrowserFetch({
      maxConcurrent: 1,
      findExecutable: () => '/usr/bin/fake-chrome',
      lookup: publicLookup,
      loadPlaywright: async () => ({
        chromium: {
          async launch() {
            await new Promise(resolve => { releaseFirst = resolve })
            throw new Error('done')
          },
        },
      }),
    })

    // Occupy the single Playwright slot.
    const holder = pwFetch({ url: 'https://example.com/hold', timeoutMs: 5_000, maxBodyChars: 10_000 })
    await new Promise(r => setTimeout(r, 15))

    const spaHtml = '<html><body><div id="__next"></div><script id="__NEXT_DATA__">{}</script></body></html>'
    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async () => mockResponse(spaHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
      browserFetch: pwFetch,
    }, { timeoutMs: 300, httpTimeoutMs: 100, browserTimeoutMs: 40 })

    // Internal browser queue timeout must preserve Tier 1's HTML instead of throwing WEB_ABORTED.
    const preserved = await provider.fetch({ url: 'https://example.com/queued' })
    assert.equal(preserved.statusCode, 200)
    assert.equal(preserved.body.content, spaHtml)

    // Explicit caller abort while waiting in the queue must still reject with WEB_ABORTED.
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 15)
    await assert.rejects(
      () => provider.fetch({ url: 'https://example.com/cancelled' }, ac.signal),
      err => err instanceof WebError && err.code === 'WEB_ABORTED',
    )

    releaseFirst?.()
    await holder.catch(() => {})
  })

  test('falls back to browser on empty Next.js SPA shell and preserves Tier 1 if browser fails with transient error', async () => {
    const spaHtml = '<html><head><title> - Help Center</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">{"props":{}}</script></body></html>'
    let failBrowser = false
    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async () => mockResponse(spaHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
      browserFetch: async (req) => {
        if (failBrowser) throw new WebError('browser failed', 'WEB_PROVIDER_ERROR')
        return {
          url: req.url,
          statusCode: 200,
          body: { kind: 'html', content: `<html><body><main><h1>Bybit AI Trading</h1><p>${'Connect and trade with natural language. '.repeat(5)}</p></main></body></html>` },
          truncated: false,
        }
      },
    })

    const hydrated = await provider.fetch({ url: 'https://www.bybit.com/en/help-center/article/Bybit-AI-Trading' })
    assert.match(hydrated.body.content, /Connect and trade with natural language/)

    failBrowser = true
    const fallbackToTier1 = await provider.fetch({ url: 'https://www.bybit.com/en/help-center/article/Bybit-AI-Trading' })
    assert.equal(fallbackToTier1.statusCode, 200)
    assert.equal(fallbackToTier1.body.content, spaHtml)
  })

  test('enforces byte and character caps and config validation', async () => {
    assert.throws(() => resolveConfig({ maxRedirects: -1 }), /non-negative integer/)
    assert.throws(() => resolveConfig({ maxResponseBytes: 0 }), /positive finite/)
    assert.throws(() => resolveConfig({ httpTimeoutMs: 0 }), /positive finite/)
    assert.throws(() => resolveConfig({ browserFallback: 'yes' }), /boolean/)

    const provider = createAutoFetchProvider({
      lookup: publicLookup,
      fetch: async () => mockResponse('a'.repeat(500), { status: 200, headers: { 'content-type': 'text/plain' } }),
    }, { maxResponseBytes: 200, maxBodyChars: 100, browserFallback: false })
    const res = await provider.fetch({ url: 'https://example.com/large.txt' })
    assert.equal(res.truncated, true)
    assert.equal(res.body.content.length, 100)
  })

  test('createElectronBrowserFetch multiplexes concurrent calls on a single IPC listener and detaches when idle', async () => {
    const bus = new EventEmitter()
    const sent = []
    const browserFetch = createElectronBrowserFetch({
      send(msg, cb) {
        sent.push(msg)
        cb?.(null)
        if (msg.type === 'ds-bot:web-fetch' && msg.url.includes('/ok')) {
          setTimeout(() => bus.emit('message', {
            type: 'ds-bot:web-fetch-response',
            id: msg.id,
            result: { url: msg.url, statusCode: 200, body: { kind: 'html', content: `<h1>${msg.url}</h1>` }, truncated: false },
          }), 10)
        }
      },
      on: (ev, fn) => bus.on(ev, fn),
      off: (ev, fn) => bus.off(ev, fn),
    })

    const p1 = browserFetch({ url: 'https://example.com/ok1', timeoutMs: 5000, maxBodyChars: 10000, initialPrivate: false })
    const p2 = browserFetch({ url: 'https://example.com/ok2', timeoutMs: 5000, maxBodyChars: 10000, initialPrivate: false })
    const ac = new AbortController()
    const p3 = browserFetch({ url: 'https://example.com/hang', timeoutMs: 5000, maxBodyChars: 10000, initialPrivate: false }, ac.signal)
    assert.equal(bus.listenerCount('message'), 1, 'must reuse one shared message listener')

    ac.abort()
    await assert.rejects(() => p3, err => err instanceof WebError && err.code === 'WEB_ABORTED')
    const [r1, r2] = await Promise.all([p1, p2])
    assert.match(r1.body.content, /ok1/)
    assert.match(r2.body.content, /ok2/)
    assert.ok(sent.some(m => m.type === 'ds-bot:web-fetch-abort'))
    assert.equal(bus.listenerCount('message'), 0, 'listener must detach when no requests are pending')
  })

  test('createPlaywrightBrowserFetch enforces chromiumSandbox, CDP redirect SSRF guard, MIME check, and graceful launch degrade', async () => {
    const launchArgs = []
    const cdpActions = []
    let failLaunch = false
    let responseContentType = 'text/html; charset=utf-8'
    let pausedUrl = 'https://example.com/page'

    const makePlaywright = () => ({
      chromium: {
        async launch(opts) {
          launchArgs.push(opts)
          if (failLaunch) throw new Error('sandbox unavailable')
          return {
            async newContext(ctxOpts) {
              assert.equal(ctxOpts.acceptDownloads, false)
              return {
                async newCDPSession() {
                  const emitter = new EventEmitter()
                  return {
                    on: (ev, fn) => emitter.on(ev, fn),
                    async send(method, params) {
                      cdpActions.push({ method, params })
                      if (method === 'Fetch.enable') {
                        queueMicrotask(() => emitter.emit('Fetch.requestPaused', {
                          requestId: 'r1',
                          resourceType: 'Document',
                          request: { url: pausedUrl },
                        }))
                      }
                    },
                    async detach() {},
                  }
                },
                async newPage() {
                  const emitter = new EventEmitter()
                  const frame = {}
                  return {
                    on: (ev, fn) => emitter.on(ev, fn),
                    mainFrame: () => frame,
                    url: () => pausedUrl,
                    async goto() {
                      await new Promise(r => setTimeout(r, 10))
                      emitter.emit('response', {
                        request: () => ({ isNavigationRequest: () => true }),
                        frame: () => frame,
                        status: () => 200,
                        headers: () => ({ 'content-type': responseContentType }),
                        serverAddr: async () => ({ ipAddress: '93.184.216.34' }),
                      })
                      return { status: () => 200, headers: () => ({ 'content-type': responseContentType }) }
                    },
                    async waitForLoadState() {},
                    async evaluate() { return '<html><body><h1>Sandboxed OK</h1></body></html>' },
                  }
                },
              }
            },
            async close() {},
          }
        },
      },
    })

    const pwFetch = createPlaywrightBrowserFetch({
      loadPlaywright: async () => makePlaywright(),
      findExecutable: () => '/usr/bin/fake-chrome',
      lookup: async (host) => host.includes('rebind') ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
    })

    const ok = await pwFetch({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000, initialPrivate: false })
    assert.equal(launchArgs[0].chromiumSandbox, true)
    assert.equal(ok.statusCode, 200)
    assert.match(ok.body.content, /Sandboxed OK/)

    // CDP intercepts redirect to DNS-resolved private host.
    pausedUrl = 'https://rebind.example/secret'
    await assert.rejects(
      () => pwFetch({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000, initialPrivate: false }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.ok(cdpActions.some(a => a.method === 'Fetch.failRequest'))

    // Rejects unsupported binary MIME.
    pausedUrl = 'https://example.com/file.pdf'
    responseContentType = 'application/pdf'
    await assert.rejects(
      () => pwFetch({ url: 'https://example.com/file.pdf', timeoutMs: 5000, maxBodyChars: 10000, initialPrivate: false }),
      err => err instanceof WebError && err.code === 'WEB_UNSUPPORTED_CONTENT_TYPE',
    )

    // Degrades cleanly to undefined when sandboxed launch is unsupported.
    failLaunch = true
    assert.equal(await pwFetch({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000, initialPrivate: false }), undefined)
  })

  test('createPlaywrightBrowserFetch stops loading on private serverAddr and aborts hanging final DNS at deadline', async () => {
    const actions = []
    let serverIp = '127.0.0.1'
    let hangFinalDns = false
    const makePw = () => ({
      chromium: {
        async launch() {
          return {
            async newContext() {
              return {
                async newCDPSession() {
                  const emitter = new EventEmitter()
                  return {
                    on: (ev, fn) => emitter.on(ev, fn),
                    async send(method) { actions.push(method) },
                    async detach() {},
                  }
                },
                async newPage() {
                  const emitter = new EventEmitter()
                  const frame = {}
                  return {
                    on: (ev, fn) => emitter.on(ev, fn),
                    mainFrame: () => frame,
                    url: () => 'https://final.example.com/page',
                    async goto() {
                      emitter.emit('response', {
                        request: () => ({ isNavigationRequest: () => true, url: () => 'https://final.example.com/page' }),
                        frame: () => frame,
                        status: () => 200,
                        headers: () => ({ 'content-type': 'text/html' }),
                        serverAddr: async () => ({ ipAddress: serverIp }),
                      })
                      await new Promise(r => setTimeout(r, 10))
                      return { status: () => 200, headers: () => ({ 'content-type': 'text/html' }) }
                    },
                    async waitForLoadState() {},
                    async evaluate() { return '<h1>OK</h1>' },
                  }
                },
              }
            },
            async close() { actions.push('browser.close') },
          }
        },
      },
    })

    const pwFetch = createPlaywrightBrowserFetch({
      loadPlaywright: async () => makePw(),
      findExecutable: () => '/usr/bin/fake-chrome',
      lookup: async (host) => {
        if (hangFinalDns && host === 'final.example.com') return new Promise(() => {})
        return [{ address: '93.184.216.34', family: 4 }]
      },
    })

    await assert.rejects(
      () => pwFetch({ url: 'https://start.example.com/page', timeoutMs: 2000, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.ok(actions.includes('Page.stopLoading'))
    assert.ok(actions.includes('browser.close'))

    serverIp = '93.184.216.34'
    hangFinalDns = true
    await assert.rejects(
      () => pwFetch({ url: 'https://start.example.com/page', timeoutMs: 60, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_FETCH_TIMEOUT',
    )
  })

  // Regression harness for the connected-IP SSRF guard race: page.goto() and networkidle
  // resolve while the async res.serverAddr() CDP RPC is still in flight.
  const makeRaceHarness = ({ serverAddrImpl, contentType = 'text/html', emitResponseEvent = true, gotoError = null, extraResponses = [], lateEvaluateResponse = null } = {}) => {
    const state = { evaluateCalls: 0, stopLoading: 0, closes: 0 }
    const pw = {
      chromium: {
        async launch() {
          return {
            async newContext() {
              return {
                async newCDPSession() {
                  const emitter = new EventEmitter()
                  return {
                    on: (ev, fn) => emitter.on(ev, fn),
                    async send(method) { if (method === 'Page.stopLoading') state.stopLoading += 1 },
                    async detach() {},
                  }
                },
                async newPage() {
                  const emitter = new EventEmitter()
                  const frame = {}
                  const navResponse = {
                    request: () => ({ isNavigationRequest: () => true, url: () => 'https://example.com/page' }),
                    frame: () => frame,
                    status: () => 200,
                    headers: () => ({ 'content-type': contentType }),
                    serverAddr: serverAddrImpl,
                  }
                  return {
                    on: (ev, fn) => emitter.on(ev, fn),
                    mainFrame: () => frame,
                    url: () => 'https://example.com/page',
                    async goto() {
                      if (emitResponseEvent) emitter.emit('response', navResponse)
                      for (const extra of extraResponses) emitter.emit('response', extra(frame))
                      if (gotoError) throw gotoError
                      return navResponse
                    },
                    async waitForLoadState() {},
                    async evaluate() {
                      state.evaluateCalls += 1
                      if (lateEvaluateResponse) emitter.emit('response', lateEvaluateResponse(frame))
                      return '<h1>private intranet body</h1>'
                    },
                  }
                },
              }
            },
            async close() { state.closes += 1 },
          }
        },
      },
    }
    const fetchFn = createPlaywrightBrowserFetch({
      loadPlaywright: async () => pw,
      findExecutable: () => '/usr/bin/fake-chrome',
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    return { state, fetchFn }
  }
  const slowServerAddr = (ipAddress, delayMs = 25) => async () => {
    await new Promise(r => setTimeout(r, delayMs))
    return { ipAddress }
  }

  test('slow serverAddr() resolving to a private IP after goto/networkidle still blocks with WEB_REDIRECT_BLOCKED before extraction', async () => {
    const { state, fetchFn } = makeRaceHarness({ serverAddrImpl: slowServerAddr('127.0.0.1') })
    await assert.rejects(
      () => fetchFn({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(state.evaluateCalls, 0, 'page body must never be extracted for a blocked connected IP')
    assert.ok(state.stopLoading >= 1, 'Page.stopLoading must fire once the private connected IP is known')
  })

  test('slow serverAddr() on a later navigation response with unsupported content type still rejects WEB_UNSUPPORTED_CONTENT_TYPE', async () => {
    // The initial goto() response is a fast text/html navigation; a subsequent main-frame
    // navigation response carries application/pdf whose slow serverAddr() verdict lands after
    // goto/networkidle resolved. Without draining in-flight inspections, the unsupported
    // content-type capture is missed entirely (the goto-response headers fallback only sees
    // text/html) and the binary page is returned as a 200 success.
    const pdfResponse = (frame) => ({
      request: () => ({ isNavigationRequest: () => true, url: () => 'https://example.com/file.pdf' }),
      frame: () => frame,
      status: () => 200,
      headers: () => ({ 'content-type': 'application/pdf' }),
      serverAddr: slowServerAddr('93.184.216.34'),
    })
    const { state, fetchFn } = makeRaceHarness({
      serverAddrImpl: async () => ({ ipAddress: '93.184.216.34' }),
      contentType: 'text/html',
      extraResponses: [pdfResponse],
    })
    await assert.rejects(
      () => fetchFn({ url: 'https://example.com/file.pdf', timeoutMs: 5000, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_UNSUPPORTED_CONTENT_TYPE',
    )
    assert.equal(state.evaluateCalls, 0)
  })

  test('page.goto() response is enforced even when no response event is emitted', async () => {
    const { state, fetchFn } = makeRaceHarness({
      serverAddrImpl: slowServerAddr('127.0.0.1'),
      emitResponseEvent: false,
    })
    await assert.rejects(
      () => fetchFn({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(state.evaluateCalls, 0)
  })

  test('hung serverAddr() respects timeoutMs and caller abort instead of hanging the fetch', async () => {
    const hung = makeRaceHarness({ serverAddrImpl: () => new Promise(() => {}) })
    await assert.rejects(
      () => hung.fetchFn({ url: 'https://example.com/page', timeoutMs: 150, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_FETCH_TIMEOUT',
    )
    assert.equal(hung.state.evaluateCalls, 0)

    const aborted = makeRaceHarness({ serverAddrImpl: () => new Promise(() => {}) })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 30)
    await assert.rejects(
      () => aborted.fetchFn({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000 }, ac.signal),
      err => err instanceof WebError && err.code === 'WEB_ABORTED',
    )
    assert.equal(aborted.state.evaluateCalls, 0)
  })

  test('page.goto() rejection caused by blocked-IP stopLoading/close still surfaces WEB_REDIRECT_BLOCKED', async () => {
    const { state, fetchFn } = makeRaceHarness({
      serverAddrImpl: slowServerAddr('127.0.0.1'),
      gotoError: new Error('Navigation interrupted by browser close'),
    })
    await assert.rejects(
      () => fetchFn({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_REDIRECT_BLOCKED',
    )
    assert.equal(state.evaluateCalls, 0)
  })

  test('late navigation with hung serverAddr() racing extraction rejects timeout/abort instead of returning content', async () => {
    // The initial navigation checks out fast and extraction starts; a late client-side
    // navigation response arrives during page.evaluate() whose serverAddr() never resolves.
    // The post-extraction drain must stay bounded by the deadline so timeoutMs / caller abort
    // propagate as errors rather than the fetch hanging or returning the extracted content.
    const hungLateResponse = (frame) => ({
      request: () => ({ isNavigationRequest: () => true, url: () => 'https://example.com/late' }),
      frame: () => frame,
      status: () => 200,
      headers: () => ({ 'content-type': 'text/html' }),
      serverAddr: () => new Promise(() => {}),
    })
    const fastPublic = async () => ({ ipAddress: '93.184.216.34' })

    const timedOut = makeRaceHarness({ serverAddrImpl: fastPublic, lateEvaluateResponse: hungLateResponse })
    await assert.rejects(
      () => timedOut.fetchFn({ url: 'https://example.com/page', timeoutMs: 150, maxBodyChars: 10000 }),
      err => err instanceof WebError && err.code === 'WEB_FETCH_TIMEOUT',
    )

    const aborted = makeRaceHarness({ serverAddrImpl: fastPublic, lateEvaluateResponse: hungLateResponse })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 30)
    await assert.rejects(
      () => aborted.fetchFn({ url: 'https://example.com/page', timeoutMs: 5000, maxBodyChars: 10000 }, ac.signal),
      err => err instanceof WebError && err.code === 'WEB_ABORTED',
    )
  })

  test('real loopback HTTP contract: registers via apply(ctx), follows redirect, and passes browser UA check', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/article' })
        res.end()
        return
      }
      if (req.url === '/article') {
        if (!/Mozilla\/5\.0/.test(String(req.headers['user-agent'] ?? ''))) {
          res.writeHead(403, { 'Content-Type': 'text/html' })
          res.end('Forbidden bot UA')
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end('<html><body><h1>Live Contract</h1><p>Browser-compatible headers passed.</p></body></html>')
        return
      }
      res.writeHead(403, { 'Content-Type': 'text/html' })
      res.end('WAF Blocked')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    try {
      let registered
      apply({ web: { registerFetchProvider(p) { registered = p } } })
      assert.equal(registered.id, 'auto')
      const res = await registered.fetch({ url: `http://127.0.0.1:${port}/redirect` })
      assert.equal(res.statusCode, 200)
      assert.equal(res.url, `http://127.0.0.1:${port}/article`)
      assert.match(res.body.content, /Browser-compatible headers passed/)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })

  test('extractVisibleText, shouldFallbackToBrowser, and sniffHtmlCharset stay linear-time on pathological unclosed HTML', () => {
    const inputs = [
      '<!--'.repeat(25_000),
      '<'.repeat(100_000),
      `${'<'.repeat(50_000)}>`,
      `${'<a '.repeat(30_000)}>`,
      `${'<a "'.repeat(30_000)}>`,
      '<script '.repeat(12_500),
      '<div '.repeat(20_000),
    ]
    const t0 = performance.now()
    for (const html of inputs) {
      extractVisibleText(html)
      shouldFallbackToBrowser({ statusCode: 200, body: { kind: 'html', content: html } })
    }
    sniffHtmlCharset(new TextEncoder().encode('<meta '.repeat(680)))
    const elapsedMs = performance.now() - t0
    assert.ok(elapsedMs < 500, `expected linear-time HTML scanning (<500ms), took ${elapsedMs.toFixed(1)}ms`)
  })

  test('extractVisibleText preserves HTML5 semantics for bare <, custom elements, non-void /> tags, and whitespace closing tags', () => {
    // Non-void tags with trailing / must still strip their body (only <svg .../> is self-closing).
    assert.equal(
      extractVisibleText('<script src=https://cdn.example/a/>SECRET_SCRIPT()</script><p>Hello</p>'),
      'Hello',
    )
    assert.equal(
      extractVisibleText('<script src="a.js" />SECRET_XHTML()</script><p>World</p>'),
      'World',
    )
    assert.equal(
      extractVisibleText('<script data-x="<br/>">SECRET_ATTR()</script><p>Clean</p>'),
      'Clean',
    )
    assert.equal(
      extractVisibleText('<svg viewBox="0 0 10 10" /><p>After self-closing SVG</p>'),
      'After self-closing SVG',
    )
    // Bare '<' in text must not swallow a following <script> open tag.
    assert.equal(
      extractVisibleText('<div>a < b<script>LEAK()</script>x</div>'),
      'a < b x',
    )
    assert.equal(
      extractVisibleText('<div>a <b<script>LEAK2()</script>x</div>'),
      'a <b x',
    )
    // Hyphenated custom elements like <svg-icon> must not be truncated to <svg>.
    assert.equal(
      extractVisibleText('<svg-icon>icon</svg-icon><main>Important Article</main><svg>hidden</svg>'),
      'icon Important Article',
    )
    // Closing tags with whitespace or attributes must match.
    assert.equal(
      extractVisibleText('<script>HIDDEN_1()</script ><p>Mid</p><SCRIPT>HIDDEN_2()</SCRIPT\t\n><p>End</p>'),
      'Mid End',
    )
  })

  test('sniffHtmlCharset handles unquoted, nested-quote, truncated http-equiv, and ignores meta name content', () => {
    const enc = s => new TextEncoder().encode(s)
    assert.equal(
      sniffHtmlCharset(enc('<meta http-equiv="Content-Type" content=text/html;charset=gb2312>')),
      'gb2312',
    )
    assert.equal(
      sniffHtmlCharset(enc(`<meta http-equiv="Content-Type" content="text/html; p='a'; charset=gb18030">`)),
      'gb18030',
    )
    // Truncated at the 4096-byte head boundary right before the closing quote
    const metaTag = '<meta http-equiv="Content-Type" content="text/html; charset=shift_jis">'
    const pad = ' '.repeat(4096 - (metaTag.length - 2))
    assert.equal(
      sniffHtmlCharset(enc(`${pad}${metaTag}`)),
      'shift_jis',
    )
    // <meta name="description" content="charset=foo"> must not override real <meta charset="utf-8">
    assert.equal(
      sniffHtmlCharset(enc('<meta name="description" content="charset=latin1"><meta charset="utf-8">')),
      'utf-8',
    )
  })
})
