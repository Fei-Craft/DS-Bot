import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { describe, test } from 'node:test'
import { createProxyBridge } from '../src/proxy-bridge.mjs'
import { createWebFetchBridge, createWebFetchSessionProxy } from '../src/web-fetch.mjs'

function createFakeElectron({ onLoad } = {}) {
  const partitionMap = new Map()
  const windows = []
  const session = {
    fromPartition(name) {
      let ses = partitionMap.get(name)
      if (!ses) {
        ses = new EventEmitter()
        ses.name = name
        ses.clearStorageCount = 0
        ses.clearCacheCount = 0
        ses.clearAuthCacheCount = 0
        ses.permissionDecisions = []
        ses.beforeRequestHandler = null
        ses.headersReceivedHandler = null
        ses.completedHandler = null
        ses.setPermissionRequestHandler = (fn) => { ses.permissionHandler = fn }
        ses.setPermissionCheckHandler = (fn) => { ses.permissionCheckHandler = fn }
        ses.clearStorageData = async () => { ses.clearStorageCount += 1 }
        ses.clearCache = async () => { ses.clearCacheCount += 1 }
        ses.clearAuthCache = async () => { ses.clearAuthCacheCount += 1 }
        ses.setProxy = async (config) => { ses.proxyConfig = config }
        ses.webRequest = {
          onBeforeRequest: (fn) => { ses.beforeRequestHandler = fn },
          onHeadersReceived: (fn) => { ses.headersReceivedHandler = fn },
          onCompleted: (fn) => { ses.completedHandler = fn },
        }
        partitionMap.set(name, ses)
      }
      return ses
    },
  }

  class FakeBrowserWindow {
    constructor(options) {
      this.options = options
      this.destroyed = false
      this.audioMuted = false
      this.webContents = new EventEmitter()
      this.webContents.currentUrl = ''
      this.webContents.setAudioMuted = (muted) => { this.audioMuted = muted }
      this.webContents.setWindowOpenHandler = (fn) => { this.windowOpenHandler = fn }
      this.webContents.getURL = () => this.webContents.currentUrl
      this.webContents.loadURL = async (url) => {
        this.webContents.currentUrl = url
        const ses = options.webPreferences.session
        await onLoad({ win: this, wc: this.webContents, ses, url })
      }
      this.webContents.executeJavaScript = async (script) => {
        if (typeof this._eval === 'function') return this._eval(script)
        return { url: this.webContents.currentUrl, contentType: 'text/html', html: '<html><body>Default</body></html>', text: 'Default' }
      }
      windows.push(this)
    }
    isDestroyed() { return this.destroyed }
    destroy() {
      this.destroyed = true
      this.webContents.emit('destroyed')
    }
  }

  return { BrowserWindow: FakeBrowserWindow, session, partitionMap, windows }
}

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }]

// Rejects fast if the awaited promise never settles, so a regressed slot leak fails
// deterministically instead of hanging the whole test run.
function withDeadline(promise, label, ms = 3000) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`deadline exceeded: ${label}`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

describe('createWebFetchBridge', () => {
  test('renders page in bounded non-persistent partition pool, hardens window, and unbinds/clears on release', async () => {
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        assert.ok(!ses.name.startsWith('persist:'))
        assert.match(ses.name, /^web-fetch-slot-\d+$/)
        assert.equal(win.options.show, false)
        assert.equal(win.options.skipTaskbar, true)
        assert.equal(win.options.focusable, false)
        assert.equal(win.audioMuted, true)
        assert.equal(win.options.webPreferences.sandbox, true)
        assert.equal(win.options.webPreferences.contextIsolation, true)
        assert.equal(win.options.webPreferences.nodeIntegration, false)
        assert.deepEqual(win.windowOpenHandler(), { action: 'deny' })
        assert.equal(ses.permissionCheckHandler(), false)
        ses.permissionHandler(wc, 'geolocation', decision => ses.permissionDecisions.push(decision))

        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'Content-Type': ['text/html; charset=utf-8'] } })
        win._eval = (script) => {
          if (script.includes('innerText || \'\').trim().length')) return 420
          return {
            url,
            contentType: 'text/html',
            html: '<html><body><h1>Bybit AI Trading</h1><p>Rendered article</p></body></html>',
            text: 'Bybit AI Trading Rendered article',
          }
        }
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })

    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: publicLookup,
      maxConcurrent: 2,
      settlePollMs: 5,
      maxSettleWaitMs: 30,
    })

    for (let i = 0; i < 4; i += 1) {
      const response = await new Promise((resolve) => {
        assert.equal(bridge.handle({ type: 'ds-bot:web-fetch', id: `req-${i}`, url: 'https://www.bybit.com/en/help', timeoutMs: 5000, maxBodyChars: 50000 }, resolve), true)
      })
      assert.equal(response.result.statusCode, 200)
      assert.match(response.result.body.content, /Rendered article/)
    }

    // Wait one tick for the final async session clearStorageData/clearCache/clearAuthCache to settle.
    await new Promise(r => setImmediate(r))

    // Bounded pool: 4 sequential requests never create more than maxConcurrent partitions.
    assert.ok(electron.partitionMap.size <= 2)
    for (const ses of electron.partitionMap.values()) {
      assert.equal(ses.beforeRequestHandler, null, 'webRequest onBeforeRequest must be unbound')
      assert.equal(ses.headersReceivedHandler, null, 'webRequest onHeadersReceived must be unbound')
      assert.equal(ses.completedHandler, null, 'webRequest onCompleted must be unbound')
      assert.equal(ses.listenerCount('will-download'), 0, 'will-download listener must be removed')
      assert.ok(ses.clearStorageCount > 0 && ses.clearCacheCount > 0 && ses.clearAuthCacheCount > 0)
    }
    bridge.close()
  })

  test('releases concurrency slots after aborts and timeouts so later fetches never deadlock', async () => {
    let hang = true
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        if (hang) return
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Recovered</h1>', text: 'Recovered' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: publicLookup,
      maxConcurrent: 2,
    })

    // Abort two requests (filling all 2 slots).
    const p1 = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'a1', url: 'https://example.com/1', timeoutMs: 10000 }, resolve))
    const p2 = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'a2', url: 'https://example.com/2', timeoutMs: 10000 }, resolve))
    await new Promise(r => setTimeout(r, 15))
    bridge.handle({ type: 'ds-bot:web-fetch-abort', id: 'a1' }, () => {})
    bridge.handle({ type: 'ds-bot:web-fetch-abort', id: 'a2' }, () => {})
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1.code, 'WEB_ABORTED')
    assert.equal(r2.code, 'WEB_ABORTED')

    // Next request must run and succeed immediately (slots were released).
    hang = false
    const r3 = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'a3', url: 'https://example.com/3', timeoutMs: 5000 }, resolve))
    assert.equal(r3.result.statusCode, 200)
    assert.match(r3.result.body.content, /Recovered/)
    bridge.close()
  })

  test('rejects will-download and unsupported binary MIME immediately with WEB_UNSUPPORTED_CONTENT_TYPE', async () => {
    let mode = 'download'
    let downloadCanceled = false
    const electron = createFakeElectron({
      async onLoad({ wc, ses }) {
        if (mode === 'download') {
          ses.emit('will-download', {}, { cancel() { downloadCanceled = true } })
          return
        }
        let canceled = false
        ses.headersReceivedHandler?.({
          resourceType: 'mainFrame',
          statusCode: 200,
          ip: '93.184.216.34',
          responseHeaders: { 'Content-Type': ['application/pdf'] },
        }, ({ cancel }) => { canceled = cancel })
        assert.equal(canceled, true)
        queueMicrotask(() => wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://example.com/a.pdf', true))
      },
    })
    const bridge = createWebFetchBridge({ BrowserWindow: electron.BrowserWindow, session: electron.session, lookup: publicLookup })

    const dl = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'dl-1', url: 'https://example.com/archive.zip', timeoutMs: 5000 }, resolve))
    assert.equal(downloadCanceled, true)
    assert.equal(dl.code, 'WEB_UNSUPPORTED_CONTENT_TYPE')

    mode = 'pdf'
    const pdf = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'pdf-1', url: 'https://example.com/a.pdf', timeoutMs: 5000 }, resolve))
    assert.equal(pdf.code, 'WEB_UNSUPPORTED_CONTENT_TYPE')
    bridge.close()
  })

  test('blocks literal, DNS-resolved, IP-header, credentialed, and mainFrame data: SSRF attempts', async () => {
    const electron = createFakeElectron({
      async onLoad({ wc, ses }) {
        // 1. mainFrame data: URL blocked
        let dataBlocked = false
        ses.beforeRequestHandler({ url: 'data:text/html,<h1>x</h1>', resourceType: 'mainFrame' }, ({ cancel }) => { dataBlocked = cancel })
        assert.equal(dataBlocked, true)

        // 2. Credentialed URL blocked
        let credBlocked = false
        ses.beforeRequestHandler({ url: 'https://user:pass@example.com/', resourceType: 'mainFrame' }, ({ cancel }) => { credBlocked = cancel })
        assert.equal(credBlocked, true)

        // 3. DNS-resolved private target blocked
        const dnsBlocked = await new Promise((resolve) => {
          ses.beforeRequestHandler({ url: 'https://rebind.nip.io/admin', resourceType: 'mainFrame' }, ({ cancel }) => resolve(cancel))
        })
        assert.equal(dnsBlocked, true)

        // 4. Private IP reported in onHeadersReceived blocked
        let ipBlocked = false
        ses.headersReceivedHandler({ resourceType: 'subFrame', statusCode: 200, ip: '127.0.0.1', responseHeaders: {} }, ({ cancel }) => { ipBlocked = cancel })
        assert.equal(ipBlocked, true)

        queueMicrotask(() => wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://rebind.nip.io/admin', true))
      },
    })

    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: async (host) => host.includes('rebind') ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }],
    })
    const response = await new Promise((resolve) => {
      bridge.handle({ type: 'ds-bot:web-fetch', id: 'req-ssrf', url: 'https://public.example.com/jump', timeoutMs: 5000, maxBodyChars: 10000 }, resolve)
    })
    assert.equal(response.code, 'WEB_REDIRECT_BLOCKED')
    assert.match(response.error, /private address/i)
    assert.equal(electron.windows[0].destroyed, true)
    bridge.close()
  })

  test('fails fast when a main-frame redirect is cancelled for credentials or foreign scheme', async () => {
    let target = 'https://user:pass@example.com/secret'
    const electron = createFakeElectron({
      async onLoad({ wc, ses }) {
        let canceled = false
        ses.beforeRequestHandler({ url: target, resourceType: 'mainFrame' }, ({ cancel }) => { canceled = cancel })
        assert.equal(canceled, true)
        queueMicrotask(() => wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', target, true))
      },
    })
    const bridge = createWebFetchBridge({ BrowserWindow: electron.BrowserWindow, session: electron.session, lookup: publicLookup })

    const cred = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'c1', url: 'https://example.com/start', timeoutMs: 5000 }, resolve))
    assert.equal(cred.code, 'WEB_BLOCKED_URL')

    target = 'file:///etc/passwd'
    const scheme = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'c2', url: 'https://example.com/start', timeoutMs: 5000 }, resolve))
    assert.equal(scheme.code, 'WEB_INVALID_URL')
    bridge.close()
  })

  test('ignores unrelated IPC messages and truncates oversized text responses', async () => {
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['application/json'] } })
        win._eval = () => ({ url, contentType: 'application/json', html: '', text: 'x'.repeat(2500) })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({ BrowserWindow: electron.BrowserWindow, session: electron.session, lookup: publicLookup })
    assert.equal(bridge.handle({ type: 'ds-bot:other', id: '1' }, () => {}), false)

    const response = await new Promise((resolve) => {
      bridge.handle({ type: 'ds-bot:web-fetch', id: 'req-json', url: 'https://api.example.com/data', timeoutMs: 5000, maxBodyChars: 1200 }, resolve)
    })
    assert.equal(response.result.body.kind, 'text')
    assert.equal(response.result.body.content.length, 1200)
    assert.equal(response.result.truncated, true)
    bridge.close()
  })

  test('releases browser slots immediately when aborted or timed out during pending DNS lookups', async () => {
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Unblocked</h1>', text: 'Unblocked' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
      lookup: async (host) => {
        if (host === 'stall.example.com') return new Promise(() => {})
        return [{ address: '93.184.216.34', family: 4 }]
      },
    })

    const stalled = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'dns-1', url: 'https://stall.example.com/a', timeoutMs: 5000 }, resolve))
    const queued = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'dns-2', url: 'https://ok.example.com/b', timeoutMs: 5000 }, resolve))
    await new Promise(r => setTimeout(r, 15))
    bridge.handle({ type: 'ds-bot:web-fetch-abort', id: 'dns-1' }, () => {})

    const [r1, r2] = await Promise.all([stalled, queued])
    assert.equal(r1.code, 'WEB_ABORTED')
    assert.equal(r2.result.statusCode, 200)
    assert.match(r2.result.body.content, /Unblocked/)
    assert.equal(electron.windows.length, 1, 'aborted DNS task must never construct a BrowserWindow')
    bridge.close()
  })

  test('cancels subframe/script downloads without aborting readable HTML page fetches', async () => {
    let subDownloadCanceled = false
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        let headersCanceled = false
        ses.headersReceivedHandler?.({
          resourceType: 'mainFrame',
          url,
          statusCode: 200,
          ip: '93.184.216.34',
          responseHeaders: { 'Content-Type': ['text/html; charset=utf-8'] },
        }, ({ cancel }) => { headersCanceled = cancel })
        assert.equal(headersCanceled, false)

        // Subframe triggers an installer download before did-finish-load.
        ses.emit('will-download', {}, {
          getURL: () => 'https://cdn.example.com/installer.dmg',
          getURLChain: () => ['https://cdn.example.com/installer.dmg'],
          cancel() { subDownloadCanceled = true },
        })

        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Install Instructions</h1>', text: 'Install Instructions' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: publicLookup,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })
    const res = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'sub-dl', url: 'https://example.com/download', timeoutMs: 5000 }, resolve))
    assert.equal(subDownloadCanceled, true)
    assert.equal(res.result.statusCode, 200)
    assert.match(res.result.body.content, /Install Instructions/)
    bridge.close()
  })

  test('DNS-private initial host does not unlock redirects to other private hosts or literal private IPs', async () => {
    const electron = createFakeElectron({
      async onLoad({ wc, ses }) {
        let metaBlocked = false
        ses.beforeRequestHandler({ url: 'http://169.254.169.254/latest/meta-data', resourceType: 'mainFrame' }, ({ cancel }) => { metaBlocked = cancel })
        assert.equal(metaBlocked, true)

        const otherPrivBlocked = await new Promise((resolve) => {
          ses.beforeRequestHandler({ url: 'http://other.corp/secret', resourceType: 'mainFrame' }, ({ cancel }) => resolve(cancel))
        })
        assert.equal(otherPrivBlocked, true)

        queueMicrotask(() => wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://other.corp/secret', true))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: async (host) => host === 'wiki.corp'
        ? [{ address: '10.0.0.5', family: 4 }]
        : [{ address: '10.0.0.6', family: 4 }],
    })
    const res = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'priv-redir', url: 'http://wiki.corp/start', timeoutMs: 5000 }, resolve))
    assert.equal(res.code, 'WEB_REDIRECT_BLOCKED')
    bridge.close()
  })

  test('retires a partition instead of reusing it when storage/cache cleanup rejects', async () => {
    const seenPartitions = []
    let failCleanupOnce = true
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        seenPartitions.push(ses.name)
        if (failCleanupOnce) {
          failCleanupOnce = false
          ses.clearStorageData = async () => { throw new Error('disk busy') }
        }
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>OK</h1>', text: 'OK' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })

    const r1 = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'cl-1', url: 'https://example.com/1', timeoutMs: 5000 }, resolve))
    const r2 = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'cl-2', url: 'https://example.com/2', timeoutMs: 5000 }, resolve))
    const r3 = await new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'cl-3', url: 'https://example.com/3', timeoutMs: 5000 }, resolve))
    assert.equal(r1.result.statusCode, 200)
    assert.equal(r2.result.statusCode, 200)
    assert.equal(r3.result.statusCode, 200)
    assert.equal(seenPartitions[0], 'web-fetch-slot-0')
    assert.notEqual(seenPartitions[1], 'web-fetch-slot-0', 'dirty partition must never be reused')
    assert.equal(seenPartitions[2], seenPartitions[1], 'clean replacement partition is recycled normally')
    bridge.close()
  })

  test('hung configureSession aborted or timed out unwinds, retires the tainted partition, and never deadlocks the slot', async () => {
    const seen = []
    let configureCalls = 0
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Configured</h1>', text: 'Configured' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const configureSession = (ses) => {
      seen.push(ses.name)
      configureCalls += 1
      // configureSession runs before the window exists, so win.destroy() can never wake a
      // stalled setProxy IPC: the first two calls hang forever, the third resolves normally.
      return configureCalls <= 2 ? new Promise(() => {}) : Promise.resolve()
    }
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession,
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
      cleanupTimeoutMs: 200,
    })

    // 1. Aborted mid-configure: resolves immediately with WEB_ABORTED.
    const pAbort = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'cfg-abort', url: 'https://example.com/a', timeoutMs: 10000 }, resolve))
    await new Promise(r => setTimeout(r, 15))
    bridge.handle({ type: 'ds-bot:web-fetch-abort', id: 'cfg-abort' }, () => {})
    const rAbort = await withDeadline(pAbort, 'aborting a hung configureSession')
    assert.equal(rAbort.code, 'WEB_ABORTED')

    // 2. Timed out mid-configure: resolves near timeoutMs, not never.
    const pTimeout = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'cfg-timeout', url: 'https://example.com/b', timeoutMs: 1000 }, resolve))
    const rTimeout = await withDeadline(pTimeout, 'timing out a hung configureSession')
    assert.equal(rTimeout.code, 'WEB_FETCH_TIMEOUT')

    // 3. The single slot was released each time and tainted partitions were retired:
    // a fresh partition serves the recovery request, which succeeds immediately.
    const r3 = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'cfg-ok', url: 'https://example.com/c', timeoutMs: 5000 }, resolve)),
      'recovery fetch after hung configureSession',
    )
    assert.equal(r3.result.statusCode, 200)
    assert.match(r3.result.body.content, /Configured/)

    assert.equal(seen[0], 'web-fetch-slot-0')
    assert.equal(seen[1], 'web-fetch-slot-1', 'aborted-during-configure partition must be retired')
    assert.equal(seen[2], 'web-fetch-slot-2', 'timed-out-during-configure partition must be retired')
    assert.equal(electron.windows.length, 1, 'a hung configureSession must never construct a BrowserWindow')
    await new Promise(r => setImmediate(r))
    for (const ses of electron.partitionMap.values()) {
      assert.ok(ses.clearStorageCount > 0, 'every touched partition still gets its cleanup attempt')
    }
    bridge.close()
  })

  test('hung executeJavaScript in the settle loop releases the slot and recycles the cleaned partition', async () => {
    const seen = []
    let hangEval = true
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        seen.push(ses.name)
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = (script) => {
          if (hangEval && script.includes('trim().length')) return new Promise(() => {})
          if (script.includes('trim().length')) return 420
          return { url, contentType: 'text/html', html: '<h1>Settled</h1>', text: 'Settled' }
        }
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 50,
      cleanupTimeoutMs: 200,
    })

    // 1. Aborted while the settle-loop TEXT_LEN probe never settles.
    const pAbort = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'settle-abort', url: 'https://example.com/a', timeoutMs: 10000 }, resolve))
    await new Promise(r => setTimeout(r, 30))
    bridge.handle({ type: 'ds-bot:web-fetch-abort', id: 'settle-abort' }, () => {})
    const rAbort = await withDeadline(pAbort, 'aborting a hung settle-loop probe')
    assert.equal(rAbort.code, 'WEB_ABORTED')

    // 2. Timed out while the probe never settles (timeoutMs must exceed the 1.5s settle budget reserve).
    const pTimeout = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'settle-timeout', url: 'https://example.com/b', timeoutMs: 2000 }, resolve))
    const rTimeout = await withDeadline(pTimeout, 'timing out a hung settle-loop probe')
    assert.equal(rTimeout.code, 'WEB_FETCH_TIMEOUT')

    // 3. Slot released; the partition was cleaned normally (no configureSession taint) and is recycled.
    hangEval = false
    const r3 = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'settle-ok', url: 'https://example.com/c', timeoutMs: 5000 }, resolve)),
      'recovery fetch after hung settle-loop probe',
    )
    assert.equal(r3.result.statusCode, 200)
    assert.match(r3.result.body.content, /Settled/)
    assert.equal(seen[0], 'web-fetch-slot-0')
    assert.equal(seen[1], 'web-fetch-slot-0', 'cleaned partition is recycled, not retired')
    assert.equal(seen[2], 'web-fetch-slot-0')
    const first = electron.partitionMap.get('web-fetch-slot-0')
    assert.ok(first.clearStorageCount >= 3 && first.clearCacheCount >= 3 && first.clearAuthCacheCount >= 3,
      'partition storage/cache/auth-cache is cleared on every release')
    bridge.close()
  })

  test('hung executeJavaScript during extraction unwinds on abort and timeout without leaking the slot', async () => {
    let hangEval = true
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['application/json'] } })
        win._eval = () => {
          if (hangEval) return new Promise(() => {})
          return { url, contentType: 'application/json', html: '', text: '{"ok":true}' }
        }
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 0,
      cleanupTimeoutMs: 200,
    })

    const pAbort = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'extract-abort', url: 'https://example.com/a', timeoutMs: 10000 }, resolve))
    await new Promise(r => setTimeout(r, 30))
    bridge.handle({ type: 'ds-bot:web-fetch-abort', id: 'extract-abort' }, () => {})
    const rAbort = await withDeadline(pAbort, 'aborting a hung extraction')
    assert.equal(rAbort.code, 'WEB_ABORTED')

    const pTimeout = new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'extract-timeout', url: 'https://example.com/b', timeoutMs: 1000 }, resolve))
    const rTimeout = await withDeadline(pTimeout, 'timing out a hung extraction')
    assert.equal(rTimeout.code, 'WEB_FETCH_TIMEOUT')

    hangEval = false
    const r3 = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'extract-ok', url: 'https://example.com/c', timeoutMs: 5000 }, resolve)),
      'recovery fetch after hung extraction',
    )
    assert.equal(r3.result.statusCode, 200)
    assert.equal(r3.result.body.content, '{"ok":true}')
    bridge.close()
  })

  test('hung storage cleanup is bounded by cleanupTimeoutMs and retires the partition instead of leaking the slot', async () => {
    const seen = []
    let hangCleanupOnce = true
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        seen.push(ses.name)
        if (hangCleanupOnce) {
          hangCleanupOnce = false
          ses.clearStorageData = () => new Promise(() => {})
        }
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>OK</h1>', text: 'OK' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
      cleanupTimeoutMs: 150,
    })

    const r1 = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'hc-1', url: 'https://example.com/1', timeoutMs: 5000 }, resolve)),
      'fetch whose storage cleanup hangs',
      4000,
    )
    assert.equal(r1.result.statusCode, 200)
    const r2 = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'hc-2', url: 'https://example.com/2', timeoutMs: 5000 }, resolve)),
      'recovery fetch after hung cleanup',
    )
    assert.equal(r2.result.statusCode, 200)
    assert.equal(seen[0], 'web-fetch-slot-0')
    assert.notEqual(seen[1], 'web-fetch-slot-0', 'partition with unconfirmed storage wipe must be retired')
    bridge.close()
  })

  test('configures public web-fetch sessions with the DNS-pinned public proxy while literal private fetches stay separate', async () => {
    const seen = []
    const loadedConfigs = []
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        loadedConfigs.push(ses.proxyConfig)
        if (ses.proxyConfig?.mode === 'fixed_servers') {
          let ipBlocked = false
          ses.headersReceivedHandler?.({
            resourceType: 'mainFrame',
            url,
            statusCode: 200,
            ip: '127.0.0.1',
            responseHeaders: { 'content-type': ['text/html'] },
          }, ({ cancel }) => { ipBlocked = cancel })
          assert.equal(ipBlocked, false, 'proxied public response must not be rejected for reporting the loopback proxy endpoint as details.ip')
        }
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Configured</h1>', text: 'Configured' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const publicProxyConfig = {
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:5555;https=127.0.0.1:5555',
      proxyBypassRules: '<-loopback>',
    }
    const directConfig = { mode: 'direct' }
    const configureSession = async (ses, options) => {
      const config = options?.initialPrivateLiteral ? directConfig : publicProxyConfig
      await Promise.resolve()
      ses.proxyConfig = config
      seen.push({ partition: ses.name, options, config })
      return { publicProxy: !options?.initialPrivateLiteral }
    }
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession,
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })

    const pub = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'pub-1', url: 'https://example.com/page', timeoutMs: 5000 }, resolve)),
      'public fetch with public proxy session',
    )
    assert.equal(pub.result.statusCode, 200)
    const priv = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'priv-1', url: 'http://127.0.0.1:3000/local', timeoutMs: 5000 }, resolve)),
      'literal private fetch with direct session',
    )
    assert.equal(priv.result.statusCode, 200)

    assert.deepEqual(seen.map(entry => entry.options?.initialPrivateLiteral), [false, true])
    assert.deepEqual(seen.map(entry => entry.config), [publicProxyConfig, directConfig])
    assert.deepEqual(loadedConfigs, [publicProxyConfig, directConfig], 'each window must only load after its own session proxy rules are applied')
    bridge.close()
  })

  test('fails closed and retires the partition when configureSession rejects', async () => {
    const seen = []
    let failConfigureOnce = true
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Configured</h1>', text: 'Configured' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const configureSession = async (ses) => {
      seen.push(ses.name)
      if (failConfigureOnce) {
        failConfigureOnce = false
        throw new Error('setProxy failed')
      }
    }
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession,
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
      cleanupTimeoutMs: 200,
    })

    const failed = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'proxy-fail', url: 'https://example.com/page', timeoutMs: 5000 }, resolve)),
      'proxy configuration failure',
    )
    assert.equal(failed.code, 'WEB_PROVIDER_ERROR')
    assert.equal(electron.windows.length, 0, 'a window must never load with unconfigured or stale proxy rules')

    const recovered = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'proxy-ok', url: 'https://example.com/page', timeoutMs: 5000 }, resolve)),
      'recovery after proxy configuration failure',
    )
    assert.equal(recovered.result.statusCode, 200)
    assert.equal(seen[0], 'web-fetch-slot-0')
    assert.notEqual(seen[1], 'web-fetch-slot-0', 'partition with failed proxy configuration must be retired')
    bridge.close()
  })

  test('createWebFetchSessionProxy routes public and initialPrivateDns via scoped public bridge while literal private uses default', async () => {
    const calls = []
    const scopeOptions = []
    const publicConfig = { mode: 'fixed_servers', proxyRules: 'http=127.0.0.1:5555;https=127.0.0.1:5555', proxyBypassRules: '<-loopback>' }
    const configure = createWebFetchSessionProxy({
      applyDefaultSessionProxy: async () => { calls.push('default') },
      getPublicSessionProxy: () => publicConfig,
      createPublicSessionScope: (opts) => {
        scopeOptions.push(opts)
        return { proxyConfig: publicConfig, answerLogin: () => null, dispose: () => { calls.push('dispose') } }
      },
    })
    const ses = { setProxy: async (config) => { calls.push(config) } }

    // Scoped intranet host routes through publicServer with explicit allowedPrivateHost/Ips.
    const intranetRes = await configure(ses, {
      initialPrivateLiteral: false,
      initialPrivateDns: true,
      allowedPrivateHost: 'wiki.corp',
      allowedPrivateIps: ['10.0.0.5'],
    })
    assert.equal(intranetRes.publicProxy, true)
    assert.ok(intranetRes.scope)
    assert.deepEqual(calls, [publicConfig])
    assert.equal(scopeOptions[0].allowedPrivateHost, 'wiki.corp')
    assert.deepEqual(scopeOptions[0].allowedPrivateIps, ['10.0.0.5'])

    // requirePublic strips any private host exemption even if initialPrivateDns/initialPrivateLiteral were passed.
    calls.length = 0
    scopeOptions.length = 0
    const strictRes = await configure(ses, {
      initialPrivateLiteral: false,
      initialPrivateDns: true,
      requirePublic: true,
      allowedPrivateHost: 'wiki.corp',
      allowedPrivateIps: ['10.0.0.5'],
    })
    assert.equal(strictRes.publicProxy, true)
    assert.equal(scopeOptions[0].allowedPrivateHost, '')
    assert.equal(scopeOptions[0].allowedPrivateIps, null)

    // Literal private fetch stays on default proxy.
    calls.length = 0
    assert.deepEqual(await configure(ses, { initialPrivateLiteral: true }), { publicProxy: false })
    assert.deepEqual(calls, ['default'])

    // Fails closed and disposes scope if setProxy fails or bridge is unready.
    const unready = createWebFetchSessionProxy({
      applyDefaultSessionProxy: async () => {},
      createPublicSessionScope: () => null,
    })
    await assert.rejects(
      () => unready(ses, { initialPrivateLiteral: false, initialPrivateDns: false }),
      /public proxy bridge is not ready/,
    )
    calls.length = 0
    await assert.rejects(
      () => configure({ setProxy: async () => { throw new Error('setProxy boom') } }, { initialPrivateLiteral: false }),
      /setProxy boom/,
    )
    assert.deepEqual(calls, ['dispose'])
  })

  test('DNS-private intranet initial host routes through scoped publicServer, tolerates loopback proxy details.ip, and blocks private redirects/rebinds', async () => {
    const scopeArgs = []
    let disposedCount = 0
    const publicConfig = {
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:5555;https=127.0.0.1:5555',
      proxyBypassRules: '<-loopback>',
    }
    const electron = createFakeElectron({
      async onLoad({ wc, ses, url }) {
        // Because the intranet fetch now runs through publicServer with pinned initial IPs,
        // details.ip reports the loopback bridge IP (127.0.0.1) and must NOT be false-rejected.
        let proxyIpBlocked = false
        ses.headersReceivedHandler({
          resourceType: 'mainFrame',
          url,
          statusCode: 200,
          ip: '127.0.0.1',
          responseHeaders: { 'content-type': ['text/html'] },
        }, ({ cancel }) => { proxyIpBlocked = cancel })
        assert.equal(proxyIpBlocked, false, 'scoped publicServer intranet host must not false-reject loopback proxy details.ip')

        const redirectBlocked = await new Promise((resolve) => {
          ses.beforeRequestHandler({ url: 'http://other.corp/secret', resourceType: 'mainFrame' }, ({ cancel }) => resolve(cancel))
        })
        assert.equal(redirectBlocked, true, 'DNS-private initial host must not unlock redirects to another private host')
        queueMicrotask(() => wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'http://other.corp/secret', true))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession: createWebFetchSessionProxy({
        applyDefaultSessionProxy: async () => { throw new Error('must not fall back to unpinned default proxy') },
        createPublicSessionScope: (opts) => {
          scopeArgs.push(opts)
          return {
            proxyConfig: publicConfig,
            answerLogin: () => ({ username: 'dsbot-public', password: 'scoped-secret' }),
            dispose: () => { disposedCount += 1 },
          }
        },
      }),
      lookup: async (host) => host === 'wiki.corp'
        ? [{ address: '10.0.0.5', family: 4 }]
        : [{ address: '10.0.0.6', family: 4 }],
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })

    const res = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'intranet-redir', url: 'http://wiki.corp/start', timeoutMs: 5000 }, resolve)),
      'DNS-private intranet initial fetch',
    )
    assert.equal(res.code, 'WEB_REDIRECT_BLOCKED')
    assert.equal(scopeArgs.length, 1)
    assert.equal(scopeArgs[0].allowedPrivateHost, 'wiki.corp')
    assert.deepEqual(scopeArgs[0].allowedPrivateIps, ['10.0.0.5'])
    assert.equal(disposedCount, 1)

    // Tier-1-to-Tier-2 rebind on an intranet host (Tier 1 saw 10.0.0.5, Tier 2 DNS now returns 10.0.0.99)
    // is rejected pre-window when initialPrivateIps is propagated.
    const rebindRes = await withDeadline(
      new Promise(resolve => bridge.handle({
        type: 'ds-bot:web-fetch',
        id: 'intranet-rebind',
        url: 'http://wiki.corp/start',
        initialPrivateIps: ['10.0.0.99'],
        timeoutMs: 5000,
      }, resolve)),
      'DNS-private intranet rebind',
    )
    assert.equal(rebindRes.code, 'WEB_REDIRECT_BLOCKED')
    bridge.close()
  })

  test('requirePublic forbids initialPrivateDns promotion when a Tier 1 SPA redirect target rebinds to a private IP', async () => {
    let defaultProxyCalls = 0
    const electron = createFakeElectron({
      async onLoad() {
        throw new Error('must never open a window when requirePublic blocks initial private DNS')
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession: createWebFetchSessionProxy({
        applyDefaultSessionProxy: async () => { defaultProxyCalls += 1 },
        createPublicSessionScope: () => ({ proxyConfig: { mode: 'fixed_servers', proxyRules: 'http=127.0.0.1:5555' }, answerLogin: () => null, dispose: () => {} }),
      }),
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })

    const resRedirect = await withDeadline(
      new Promise(resolve => bridge.handle({
        type: 'ds-bot:web-fetch',
        id: 'spa-rebind-redir',
        url: 'http://rebind.attacker.com/app',
        requirePublic: true,
        redirected: true,
        timeoutMs: 5000,
      }, resolve)),
      'requirePublic redirected SPA rebind',
    )
    assert.equal(resRedirect.code, 'WEB_REDIRECT_BLOCKED')
    assert.equal(defaultProxyCalls, 0)
    assert.equal(electron.windows.length, 0)

    const resDirect = await withDeadline(
      new Promise(resolve => bridge.handle({
        type: 'ds-bot:web-fetch',
        id: 'pub-rebind-direct',
        url: 'https://rebind.attacker.com/app',
        requirePublic: true,
        redirected: false,
        timeoutMs: 5000,
      }, resolve)),
      'requirePublic initial host rebind',
    )
    assert.equal(resDirect.code, 'WEB_BLOCKED_URL')
    assert.equal(defaultProxyCalls, 0)
    assert.equal(electron.windows.length, 0)
    bridge.close()
  })

  test('correlates real proxy-bridge HTTPS CONNECT 403 SSRF blocks across concurrent Tier 2A fetches without cross-request bleed', async () => {
    const origin = http.createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('ok'))
    await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
    const originPort = origin.address().port

    const proxyBridge = await createProxyBridge({
      getPrefs: () => ({ mode: 'direct', url: '', bypass: '' }),
      resolveSystemProxy: async () => 'DIRECT',
      getEnvProxy: () => ({ http: null, https: null, noProxy: '' }),
      dnsLookup: async (host) => {
        const bare = String(host).replace(/\.$/, '')
        if (bare === 'rebind.attacker.com' || bare === 'sub-private.example') return [{ address: '169.254.169.254', family: 4 }]
        return [{ address: '93.184.216.34', family: 4 }]
      },
      dialDirect: () => net.connect({ host: '127.0.0.1', port: originPort }),
      hasLocalFakeIpTun: () => false,
      timeoutMs: 3000,
      log: { warn: () => {} },
    })

    const sendRealConnect = (port, auth, authority) => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        method: 'CONNECT',
        path: authority,
        headers: { host: authority, 'proxy-authorization': auth },
      })
      req.once('connect', (res, socket) => { socket.destroy(); resolve({ status: res.statusCode, headers: res.headers }) })
      req.once('response', (res) => { res.resume(); resolve({ status: res.statusCode, headers: res.headers }) })
      req.once('error', reject)
      req.end()
    })

    let fetchBridge
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        const authInfo = { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: proxyBridge.publicPort, realm: 'DS Bot' }
        const creds = fetchBridge.answerProxyLogin(wc, authInfo)
        assert.ok(creds, 'answerProxyLogin must return per-task publicServer credentials')
        const auth = `Basic ${Buffer.from(`${creds.username}:${creds.password}`).toString('base64')}`

        if (url.includes('rebind.attacker.com')) {
          // Real HTTPS CONNECT to publicServer returns 403 + X-DS-Bot-Proxy-Block: ssrf;
          // Chromium NEVER fires onHeadersReceived on CONNECT failures, only did-fail-load -111.
          const reply = await sendRealConnect(proxyBridge.publicPort, auth, `rebind.attacker.com:${String(originPort)}`)
          assert.equal(reply.status, 403)
          assert.equal(reply.headers['x-ds-bot-proxy-block'], 'ssrf')
          wc.emit('did-fail-load', {}, -111, 'ERR_TUNNEL_CONNECTION_FAILED', url, true)
          return
        }
        if (url.includes('/redirect-to-rebind')) {
          const target = `https://rebind.attacker.com:${String(originPort)}/secret`
          await new Promise(resolve => ses.beforeRequestHandler({ url: target, resourceType: 'mainFrame' }, () => resolve()))
          const reply = await sendRealConnect(proxyBridge.publicPort, auth, `rebind.attacker.com:${String(originPort)}`)
          assert.equal(reply.status, 403)
          wc.emit('did-fail-load', {}, -111, 'ERR_TUNNEL_CONNECTION_FAILED', target, true)
          return
        }
        if (url.includes('/unrelated-tunnel-fail')) {
          // No SSRF block occurred on this scope: -111 must remain WEB_PROVIDER_ERROR.
          wc.emit('did-fail-load', {}, -111, 'ERR_TUNNEL_CONNECTION_FAILED', url, true)
          return
        }
        // Healthy mainFrame (even with a blocked HTTPS subresource on the same scope!)
        const subReply = await sendRealConnect(proxyBridge.publicPort, auth, `sub-private.example:${String(originPort)}`)
        assert.equal(subReply.status, 403)
        const mainReply = await sendRealConnect(proxyBridge.publicPort, auth, `public.example:${String(originPort)}`)
        assert.equal(mainReply.status, 200)
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Healthy Concurrent Page</h1>', text: 'Healthy Concurrent Page' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })

    fetchBridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession: createWebFetchSessionProxy({
        applyDefaultSessionProxy: async () => { throw new Error('unexpected default proxy') },
        createPublicSessionScope: opts => proxyBridge.createPublicSessionScope(opts),
      }),
      // TTL=0 simulation: Tier 2A's own pre-check sees a public IP, while proxyBridge resolves 169.254.169.254.
      lookup: publicLookup,
      maxConcurrent: 3,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })

    try {
      const [initialBlocked, healthyConcurrent, unrelatedFail] = await Promise.all([
        withDeadline(new Promise(resolve => fetchBridge.handle({ type: 'ds-bot:web-fetch', id: 'c-init', url: `https://rebind.attacker.com:${String(originPort)}/p`, timeoutMs: 5000 }, resolve)), 'initial HTTPS CONNECT SSRF'),
        withDeadline(new Promise(resolve => fetchBridge.handle({ type: 'ds-bot:web-fetch', id: 'c-ok', url: `https://public.example:${String(originPort)}/ok`, timeoutMs: 5000 }, resolve)), 'concurrent healthy HTTPS fetch'),
        withDeadline(new Promise(resolve => fetchBridge.handle({ type: 'ds-bot:web-fetch', id: 'c-err', url: `https://public.example:${String(originPort)}/unrelated-tunnel-fail`, timeoutMs: 5000 }, resolve)), 'concurrent unrelated -111'),
      ])
      assert.equal(initialBlocked.code, 'WEB_BLOCKED_URL')
      assert.equal(healthyConcurrent.result.statusCode, 200)
      assert.match(healthyConcurrent.result.body.content, /Healthy Concurrent Page/)
      assert.equal(unrelatedFail.code, 'WEB_PROVIDER_ERROR', 'unrelated -111 on another concurrent task must never bleed SSRF block state')

      const redirectBlocked = await withDeadline(
        new Promise(resolve => fetchBridge.handle({ type: 'ds-bot:web-fetch', id: 'c-redir', url: `https://public.example:${String(originPort)}/redirect-to-rebind`, timeoutMs: 5000 }, resolve)),
        'redirect HTTPS CONNECT SSRF',
      )
      assert.equal(redirectBlocked.code, 'WEB_REDIRECT_BLOCKED')
    } finally {
      fetchBridge.close()
      await proxyBridge.close()
      origin.closeAllConnections?.()
      await new Promise(resolve => origin.close(() => resolve()))
    }
  })

  test('classifies plain-HTTP x-ds-bot-proxy-block: ssrf 403 responses while ignoring spoofed HTTPS/unverified origin headers', async () => {
    const publicConfig = {
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:5555;https=127.0.0.1:5555',
      proxyBypassRules: '<-loopback>',
    }
    const scenarios = [
      { id: 'ssrf-initial', url: 'http://public.example/blocked', responseUrl: 'http://public.example/blocked', code: 'WEB_BLOCKED_URL' },
      { id: 'ssrf-redirect', url: 'http://public.example/start', responseUrl: 'http://private.example/secret', code: 'WEB_REDIRECT_BLOCKED' },
    ]
    for (const scenario of scenarios) {
      const electron = createFakeElectron({
        async onLoad({ wc, ses }) {
          let canceled = false
          ses.headersReceivedHandler({
            resourceType: 'mainFrame',
            url: scenario.responseUrl,
            statusCode: 403,
            ip: '127.0.0.1',
            responseHeaders: { 'X-DS-Bot-Proxy-Block': ['ssrf'], 'content-type': ['text/plain'] },
          }, ({ cancel }) => { canceled = cancel })
          assert.equal(canceled, true, 'plain-HTTP bridge SSRF header must cancel the mainFrame response')
          queueMicrotask(() => wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', scenario.responseUrl, true))
        },
      })
      const bridge = createWebFetchBridge({
        BrowserWindow: electron.BrowserWindow,
        session: electron.session,
        configureSession: async (ses) => {
          ses.proxyConfig = publicConfig
          return { publicProxy: true }
        },
        lookup: publicLookup,
        maxConcurrent: 1,
        settlePollMs: 5,
        maxSettleWaitMs: 20,
      })
      const res = await withDeadline(
        new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: scenario.id, url: scenario.url, timeoutMs: 5000 }, resolve)),
        scenario.id,
      )
      assert.equal(res.code, scenario.code)
      assert.match(res.error, /private address/i)
      bridge.close()
    }

    // Remote HTTPS origin spoofing X-DS-Bot-Proxy-Block: ssrf inside TLS (or HTTP origin without
    // an in-process scope onSsrfBlock callback) must NEVER be misclassified as a proxy SSRF block.
    for (const spoofUrl of ['https://public.example/spoof-tls', 'http://public.example/spoof-http']) {
      const electron = createFakeElectron({
        async onLoad({ win, wc, ses, url }) {
          let canceled = false
          ses.headersReceivedHandler({
            resourceType: 'mainFrame',
            url,
            statusCode: 403,
            ip: '127.0.0.1',
            responseHeaders: { 'X-DS-Bot-Proxy-Block': ['ssrf'], 'content-type': ['text/html'] },
          }, ({ cancel }) => { canceled = cancel })
          assert.equal(canceled, false, `spoofed origin header on ${url} must not cancel mainFrame`)
          ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 403, responseHeaders: { 'content-type': ['text/html'] } })
          win._eval = () => ({ url, contentType: 'text/html', html: '<html><body>Origin 403</body></html>', text: 'Origin 403' })
          queueMicrotask(() => wc.emit('did-finish-load'))
        },
      })
      const bridge = createWebFetchBridge({
        BrowserWindow: electron.BrowserWindow,
        session: electron.session,
        configureSession: async (ses) => {
          ses.proxyConfig = publicConfig
          return {
            publicProxy: true,
            scope: { answerLogin: () => ({ username: 'dsbot-public', password: 's' }), dispose: () => {} },
          }
        },
        lookup: publicLookup,
        maxConcurrent: 1,
        settlePollMs: 5,
        maxSettleWaitMs: 20,
      })
      const res = await withDeadline(
        new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: `spoof-${spoofUrl}`, url: spoofUrl, timeoutMs: 5000 }, resolve)),
        `spoofed header on ${spoofUrl}`,
      )
      assert.equal(res.result.statusCode, 403)
      assert.match(res.result.body.content, /Origin 403/)
      bridge.close()
    }
  })

  test('teardown when BrowserWindow is already destroyed does not throw on win.webContents, delivers IPC reply, disposes scope, and cleans partition', async () => {
    let scopeDisposed = 0
    let firstWindow = true
    let destroyedWc = null
    let closeAllConnectionsCalls = 0
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        ses.closeAllConnections = async () => { closeAllConnectionsCalls += 1 }
        if (firstWindow) {
          firstWindow = false
          destroyedWc = wc
          // Simulate real Electron: once BrowserWindow is destroyed, reading `win.webContents` throws.
          Object.defineProperty(win, 'webContents', {
            configurable: true,
            get() {
              if (this.destroyed) throw new TypeError('Object has been destroyed')
              return wc
            },
          })
          queueMicrotask(() => {
            win.destroyed = true
            wc.emit('destroyed')
          })
          return
        }
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<h1>Recovered After Destroy</h1>', text: 'Recovered After Destroy' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const authInfo = { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: 5555, realm: 'DS Bot' }
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession: async (ses) => {
        ses.proxyConfig = { mode: 'fixed_servers', proxyRules: 'http=127.0.0.1:5555;https=127.0.0.1:5555' }
        return {
          publicProxy: true,
          scope: {
            answerLogin: () => ({ username: 'dsbot-public', password: 'ephemeral' }),
            dispose: () => { scopeDisposed += 1 },
          },
        }
      },
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })

    const r1 = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'destroyed-1', url: 'https://example.com/gone', timeoutMs: 5000 }, resolve)),
      'destroyed BrowserWindow IPC reply',
    )
    assert.equal(r1.code, 'WEB_PROVIDER_ERROR')
    assert.equal(scopeDisposed, 1, 'publicProxyScope.dispose() must run even when BrowserWindow is already destroyed')
    assert.equal(bridge.answerProxyLogin(destroyedWc, authInfo), null, 'activeWindowLoginHandlers must be cleared on destroyed window')

    // Slot must be released and partition cleaned so the subsequent request succeeds immediately.
    const r2 = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'destroyed-2', url: 'https://example.com/ok', timeoutMs: 5000 }, resolve)),
      'recovery fetch after destroyed BrowserWindow',
    )
    assert.equal(r2.result.statusCode, 200)
    assert.match(r2.result.body.content, /Recovered After Destroy/)
    await new Promise(r => setImmediate(r))
    const slot0 = electron.partitionMap.get('web-fetch-slot-0')
    assert.ok(slot0.clearStorageCount >= 2 && slot0.clearAuthCacheCount >= 2 && closeAllConnectionsCalls >= 2)
    bridge.close()
  })

  test('public proxy session still returns ordinary WAF 403 responses without an SSRF block header', async () => {
    const publicConfig = {
      mode: 'fixed_servers',
      proxyRules: 'http=127.0.0.1:5555;https=127.0.0.1:5555',
      proxyBypassRules: '<-loopback>',
    }
    const electron = createFakeElectron({
      async onLoad({ win, wc, ses, url }) {
        let canceled = false
        ses.headersReceivedHandler({
          resourceType: 'mainFrame',
          url,
          statusCode: 403,
          ip: '127.0.0.1',
          responseHeaders: { 'content-type': ['text/html'] },
        }, ({ cancel }) => { canceled = cancel })
        assert.equal(canceled, false, 'ordinary WAF 403 must not be treated as an SSRF block')
        ses.completedHandler?.({ resourceType: 'mainFrame', statusCode: 403, responseHeaders: { 'content-type': ['text/html'] } })
        win._eval = () => ({ url, contentType: 'text/html', html: '<html><body>Access Denied by CDN WAF</body></html>', text: 'Access Denied' })
        queueMicrotask(() => wc.emit('did-finish-load'))
      },
    })
    const bridge = createWebFetchBridge({
      BrowserWindow: electron.BrowserWindow,
      session: electron.session,
      configureSession: async (ses) => {
        ses.proxyConfig = publicConfig
        return { publicProxy: true }
      },
      lookup: publicLookup,
      maxConcurrent: 1,
      settlePollMs: 5,
      maxSettleWaitMs: 20,
    })
    const res = await withDeadline(
      new Promise(resolve => bridge.handle({ type: 'ds-bot:web-fetch', id: 'waf-403', url: 'https://public.example/page', timeoutMs: 5000 }, resolve)),
      'ordinary WAF 403',
    )
    assert.equal(res.result.statusCode, 403)
    assert.match(res.result.body.content, /Access Denied/)
    bridge.close()
  })
})
