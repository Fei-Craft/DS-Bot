import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import {
  BROWSER_ERROR_CODES,
  BrowserEngineError,
  PERMISSION_REASON_KEYS,
  PERMISSION_REASON_SET,
  isBrowserEngineError,
  isTransientBrowserError,
  normalizePermissionReason,
  redactDiagnosticError,
  redactSensitiveText,
} from '../src/host/browser/cdp/errors.js'
import { CdpTransport, isSessionClosedCdpError, MAX_BUFFERED_EVENTS } from '../src/host/browser/cdp/transport.js'
import { CdpGateway } from '../src/host/browser/cdp/gateway.js'
import { PageRefRegistry, nodeIdentityOf, parseRefToken } from '../src/host/browser/cdp/ref-registry.js'
import { PageLedgerStore } from '../src/host/browser/cdp/ledger.js'
import { compactSemanticTree, SnapshotEngine } from '../src/host/browser/cdp/snapshot.js'
import { createCdpContext } from '../src/host/browser/cdp/context.js'
import { ActionDispatcher } from '../src/host/browser/cdp/actions.js'
import { ElementResolver } from '../src/host/browser/cdp/resolver.js'
import { allowWsGuardInCspHeader, computeWsGuardBlockToken, computeWsGuardToken, connectNativeCdp, createWsGuardInitScript, handlePacCspResponsePaused, installCdpNavigationGuard, launchNativeBrowser } from '../src/host/browser/cdp/launcher.js'
import { mountBrowserPlugin } from '../src/host/browser/mount.js'
import { hostResolvesToMetadata, isMetadataBrowserHost } from '../src/host/browser/url-safety.js'
import { isHeadlessShellExecutable } from '../src/host/browser/executable.js'
import { createBrowserGuardProxy } from '../src/host/browser/proxy.js'
import { createScriptSessionPool, runIsolatedScript } from '../src/host/browser/script-runner.js'
import { runInNewContext } from 'node:vm'

test('cdp/errors defines all 20 error codes, 18 permission keys, transient classification, and redaction', () => {
  assert.equal(Object.keys(BROWSER_ERROR_CODES).length, 20)
  assert.equal(PERMISSION_REASON_KEYS.length, 18)
  assert.equal(PERMISSION_REASON_SET.size, 18)

  assert.equal(normalizePermissionReason('geolocation'), 'location')
  assert.equal(normalizePermissionReason('media', { mediaTypes: ['audio'] }), 'microphone')
  assert.equal(normalizePermissionReason('media', { mediaTypes: ['video'] }), 'camera')
  assert.equal(normalizePermissionReason('clipboard-read'), 'clipboard')
  assert.equal(normalizePermissionReason('unknown-future-perm'), 'permission_prompt')

  const transient = new BrowserEngineError(BROWSER_ERROR_CODES.CDP_TIMEOUT, 'timed out', { retryability: 'transient' })
  const permanent = new BrowserEngineError(BROWSER_ERROR_CODES.STALE_REF, 'stale ref', { retryability: 'permanent' })
  assert.equal(isBrowserEngineError(transient), true)
  assert.equal(isBrowserEngineError(new Error('plain')), false)
  assert.equal(isTransientBrowserError(transient), true)
  assert.equal(isTransientBrowserError(permanent), false)

  const fakeJwt = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.payload.sig'].join('')
  const fakeBearer = ['Be', 'arer ', fakeJwt].join('')
  const redacted = redactSensitiveText(`${fakeBearer} https://a.test/cb?token=supersecret&ok=1`)
  assert.doesNotMatch(redacted, /supersecret/)
  assert.doesNotMatch(redacted, new RegExp(fakeJwt.slice(0, 16)))
  assert.match(redacted, /\(SECRET\)/)

  const fakeApiKey = ['sk', '-', '1234567890abcdef1234567890'].join('')
  const diag = redactDiagnosticError(new Error(`Authorization: ${['Be', 'arer '].join('')}${fakeApiKey}`))
  assert.doesNotMatch(diag, new RegExp(fakeApiKey.slice(0, 16)))
})

test('CdpTransport multiplexes concurrent out-of-order RPCs, enforces timeout, and bounds event ring buffer', async (t) => {
  const server = createServer((_req, res) => { res.writeHead(404); res.end() })
  const wss = new WebSocketServer({ server, path: '/cdp' })
  const pendingSlow = []
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.method === 'Test.slow') {
        pendingSlow.push(() => socket.send(JSON.stringify({ id: msg.id, result: { order: 'slow', echo: msg.params.n } })))
        return
      }
      if (msg.method === 'Test.fast') {
        socket.send(JSON.stringify({ id: msg.id, result: { order: 'fast', echo: msg.params.n } }))
        return
      }
      if (msg.method === 'Test.hang') return
      if (msg.method === 'Test.flood') {
        for (let i = 0; i < 12; i += 1) {
          socket.send(JSON.stringify({ method: 'Test.tick', params: { i }, sessionId: 's1' }))
        }
        socket.send(JSON.stringify({ id: msg.id, result: { sent: 12 } }))
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const c of wss.clients) c.terminate()
    await new Promise(resolve => wss.close(() => resolve()))
    await new Promise(resolve => server.close(() => resolve()))
  })

  const transport = new CdpTransport()
  await transport.connect(`ws://127.0.0.1:${server.address().port}/cdp`)
  t.after(() => transport.close())

  // Concurrent RPCs complete out-of-order without head-of-line blocking.
  const slowP = transport.send('Test.slow', { n: 1 })
  const fastResult = await transport.send('Test.fast', { n: 2 })
  assert.deepEqual(fastResult, { order: 'fast', echo: 2 })
  assert.equal(pendingSlow.length, 1)
  pendingSlow.shift()()
  assert.deepEqual(await slowP, { order: 'slow', echo: 1 })

  // Custom timeout raises DSB_BROWSER_CDP_TIMEOUT.
  await assert.rejects(
    () => transport.send('Test.hang', {}, { timeoutMs: 80 }),
    err => err?.code === BROWSER_ERROR_CODES.CDP_TIMEOUT && isTransientBrowserError(err),
  )

  // Event buffering keeps chronological events within MAX_BUFFERED_EVENTS cap.
  const seen = []
  transport.on('event', evt => { if (evt.method === 'Test.tick') seen.push(evt.params.i) })
  await transport.send('Test.flood', {})
  assert.equal(seen.length, 12)
  assert.equal(MAX_BUFFERED_EVENTS, 10_000)
})

test('CdpGateway enforces zero Runtime.enable, default-deny cookies, extension blocking, OOPIF worker detach, dialog fast-fail, and 4-state ownership', async () => {
  const sent = []
  const fakeTransport = Object.assign(new EventEmitter(), {
    isSessionFresh: () => true,
    async send(method, params, opts = {}) {
      sent.push({ method, params, sessionId: opts.sessionId ?? null })
      if (method === 'Target.getTargets') {
        return {
          targetInfos: [
            { targetId: 't-page', type: 'page', url: 'https://example.test', title: 'Ex' },
            { targetId: 't-ext', type: 'page', url: 'chrome-extension://abcdef/popup.html', title: 'Ext' },
          ],
        }
      }
      if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'f-main', loaderId: 'L1', url: 'https://example.test', securityOrigin: 'https://example.test' } } }
      }
      return {}
    },
  })

  let ownership = 'agent'
  const gateway = new CdpGateway(fakeTransport, {
    getOwnership: () => ownership,
  })
  await gateway.initialize()

  // Extension target skipped automatically; main page attached WITHOUT Runtime.enable.
  assert.deepEqual(gateway.listPageRecords().map(r => r.targetId), ['t-page'])
  assert.equal(sent.some(s => s.method === 'Runtime.enable'), false, 'gateway must never send main-world Runtime.enable')

  // Direct Runtime.enable is rejected.
  await assert.rejects(
    () => gateway.send('Runtime.enable', {}, { targetId: 't-page' }),
    err => err?.code === BROWSER_ERROR_CODES.INVALID_ARGUMENT,
  )

  // Cookie reads blocked by default for agent callers, allowed only via internal flag.
  for (const method of ['Network.getCookies', 'Network.getAllCookies', 'Storage.getCookies']) {
    await assert.rejects(
      () => gateway.send(method, {}, { targetId: 't-page' }),
      err => err?.code === BROWSER_ERROR_CODES.COOKIE_READ_BLOCKED,
    )
  }
  await gateway.send('Network.getCookies', {}, { targetId: 't-page', internal: true })

  // Extension target creation and attachment blocked.
  await assert.rejects(
    () => gateway.send('Target.createTarget', { url: 'chrome-extension://abc/bg.html' }),
    err => err?.code === BROWSER_ERROR_CODES.EXTENSION_TARGET_BLOCKED,
  )
  await assert.rejects(
    () => gateway.attachPage('t-ext', { url: 'chrome-extension://abc/popup.html' }),
    err => err?.code === BROWSER_ERROR_CODES.EXTENSION_TARGET_BLOCKED,
  )

  // Non-iframe worker auto-attach immediately resumes + detaches to prevent page deadlock.
  fakeTransport.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-t-page',
    params: {
      sessionId: 's-worker-1',
      waitingForDebugger: true,
      targetInfo: { targetId: 'w-1', type: 'service_worker', url: 'https://example.test/sw.js' },
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(sent.some(s => s.method === 'Runtime.runIfWaitingForDebugger' && s.sessionId === 's-worker-1'))
  assert.ok(sent.some(s => s.method === 'Target.detachFromTarget' && s.params?.sessionId === 's-worker-1'))

  // Cross-Round JS Dialog: opening a dialog fast-fails normal commands while allowing Page.handleJavaScriptDialog.
  fakeTransport.emit('event', {
    method: 'Page.javascriptDialogOpening',
    sessionId: 's-t-page',
    params: { type: 'confirm', message: 'Leave page?', url: 'https://example.test', defaultPrompt: '', hasBrowserHandler: true },
  })
  assert.equal(gateway.getOpenDialog('t-page')?.type, 'confirm')
  await assert.rejects(
    () => gateway.send('Input.dispatchMouseEvent', { type: 'mousePressed' }, { targetId: 't-page' }),
    err => err?.code === BROWSER_ERROR_CODES.DIALOG_OPEN,
  )
  await gateway.send('Page.handleJavaScriptDialog', { accept: true }, { targetId: 't-page' })
  fakeTransport.emit('event', { method: 'Page.javascriptDialogClosed', sessionId: 's-t-page', params: { result: true } })
  assert.equal(gateway.getOpenDialog('t-page'), null)

  // 4-state ownership hard gate rejects agent commands under 'user' and 'agentDelegatedToUser'.
  ownership = 'user'
  await assert.rejects(
    () => gateway.send('Page.navigate', { url: 'https://example.test/2' }, { targetId: 't-page' }),
    err => err?.code === BROWSER_ERROR_CODES.USER_IN_CONTROL,
  )
  ownership = 'agentDelegatedToUser'
  await assert.rejects(
    () => gateway.send('Page.navigate', { url: 'https://example.test/2' }, { targetId: 't-page' }),
    err => err?.code === BROWSER_ERROR_CODES.USER_IN_CONTROL,
  )
  ownership = 'agent'
  await gateway.send('Page.navigate', { url: 'https://example.test/2' }, { targetId: 't-page' })
})

test('PageRefRegistry enforces monotonic IDs, tombstones, merge reuse, document invalidation, and host delete nonce', () => {
  const reg = new PageRefRegistry()
  assert.deepEqual(parseRefToken('@12')?.canonical, 'e12')
  assert.deepEqual(parseRefToken('[@12]')?.canonical, 'e12')
  assert.deepEqual(parseRefToken('[ref=@7]')?.canonical, 'e7')
  assert.deepEqual(parseRefToken('[ref=e7]')?.canonical, 'e7')
  assert.deepEqual(parseRefToken('F2E3')?.canonical, 'f2e3')
  assert.deepEqual(parseRefToken('@f2e3')?.canonical, 'f2e3')
  assert.deepEqual(parseRefToken('[@f2e3]')?.canonical, 'f2e3')
  assert.equal(parseRefToken('e1-btn'), null)
  assert.equal(nodeIdentityOf({ frameProvenance: 'unknown', backendNodeId: 9 }), null)

  const first = reg.replace('t1', [
    { backendNodeId: 101, frameId: 'f1', documentId: 'doc1', frameProvenance: 'main', role: 'button', name: 'Save' },
    { backendNodeId: 102, frameId: 'f1', documentId: 'doc1', frameProvenance: 'main', role: 'button', name: 'Delete' },
  ])
  assert.deepEqual(first.map(r => r.canonical), ['e1', 'e2'])

  // Merge preserves existing ref for identical identity and allocates monotonic e3 for new node.
  const merged = reg.merge('t1', [
    { backendNodeId: 101, frameId: 'f1', documentId: 'doc1', frameProvenance: 'main', role: 'button', name: 'Save' },
    { backendNodeId: 103, frameId: 'f2', documentId: 'doc2', frameProvenance: 'oopif', role: 'link', name: 'Docs' },
  ])
  assert.deepEqual(merged.map(r => r.canonical), ['e1', 'e3'])

  // Replace on the same live document preserves unchanged live DOM node identity (e1),
  // tombstones vanished refs (e2, e3), and allocates strictly monotonic e4 for new nodes.
  const second = reg.replace('t1', [
    { backendNodeId: 101, frameId: 'f1', documentId: 'doc1', frameProvenance: 'main', role: 'button', name: 'Save' },
    { backendNodeId: 104, frameId: 'f1', documentId: 'doc1', frameProvenance: 'main', role: 'button', name: 'Publish' },
  ])
  assert.deepEqual(second.map(r => r.canonical), ['e1', 'e4'])
  assert.throws(
    () => reg.resolve('t1', 'e2'),
    err => err?.code === BROWSER_ERROR_CODES.STALE_REF && err?.details?.reason === 'replaced',
  )

  // Main-frame navigation bumps generation into a disjoint f2e* namespace and tombstones all doc1 refs.
  reg.bumpGeneration('t1')
  assert.throws(
    () => reg.resolve('t1', 'e1'),
    err => err?.code === BROWSER_ERROR_CODES.STALE_REF && err?.details?.reason === 'frame-navigated',
  )
  const third = reg.replace('t1', [
    { backendNodeId: 201, frameId: 'f1', documentId: 'doc2', frameProvenance: 'main', role: 'button', name: 'Next' },
  ])
  assert.deepEqual(third.map(r => r.canonical), ['f2e1'])

  // Host-side delete confirmation binds to (targetId, url, nodeIdentity, label) and clears on document change.
  const entry = reg.resolve('t1', 'f2e1')
  reg.armDeleteConfirmation({
    targetId: 't1',
    url: 'https://example.test/item',
    nodeIdentity: entry.identity,
    frameId: 'f1',
    documentId: 'doc2',
    label: 'Delete',
  })
  assert.equal(reg.matchesDeleteConfirmation({ targetId: 't1', url: 'https://example.test/item', nodeIdentity: entry.identity, label: 'Delete' }), true)
  assert.equal(reg.matchesDeleteConfirmation({ targetId: 't1', url: 'https://example.test/other', nodeIdentity: entry.identity, label: 'Delete' }), false)
  assert.equal(reg.invalidateChangedDocuments('t1', new Set(['doc99'])), 1)
  assert.equal(reg.matchesDeleteConfirmation({ targetId: 't1', url: 'https://example.test/item', nodeIdentity: entry.identity, label: 'Delete' }), false)
})

test('PageLedgerStore persists stable p1/p2 labels with optimistic locking and preserves user tabs on finish', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ledger-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const storeA = new PageLedgerStore({ dir, botId: 'bot-1', browserInstanceId: 'inst-1' })
  const storeB = new PageLedgerStore({ dir, botId: 'bot-1', browserInstanceId: 'inst-1' })

  await storeA.syncTargets([
    { targetId: 'user-tab', url: 'https://user.example', openedBy: 'user', createdInTask: false },
  ])
  assert.equal(storeA.labelForTarget('user-tab'), 'p1')
  assert.deepEqual(storeA.taskCreatedTargetIds(), [])

  // Concurrent optimistic updates from two store handles must converge without losing writes.
  await Promise.all([
    storeA.syncTargets([
      { targetId: 'user-tab', url: 'https://user.example', openedBy: 'user', createdInTask: false },
      { targetId: 'agent-tab', url: 'https://agent.example', openedBy: 'agent', createdInTask: true },
    ]),
    storeB.update((draft) => { draft.userControlPending = true }),
  ])

  const reloaded = new PageLedgerStore({ dir, botId: 'bot-1', browserInstanceId: 'inst-1' })
  await reloaded.load()
  assert.equal(reloaded.labelForTarget('user-tab'), 'p1')
  assert.equal(reloaded.labelForTarget('agent-tab'), 'p2')
  assert.deepEqual(reloaded.taskCreatedTargetIds(), ['agent-tab'])

  await reloaded.markTaskFinished()
  assert.deepEqual(reloaded.taskCreatedTargetIds(), [])
})

test('compactSemanticTree enforces all 5 deterministic compaction rules', () => {
  const tree = {
    role: 'document',
    name: 'Test',
    states: [],
    children: [
      { role: 'text', name: '   \u00A0\u200B  ', states: [], children: [] }, // Rule 1: drop whitespace/ZW
      { role: 'generic', name: '', states: [], children: [] }, // Rule 2: drop empty anonymous wrapper
      {
        role: 'generic',
        name: '',
        states: [],
        children: [
          {
            role: 'group',
            name: '',
            states: [],
            children: [
              {
                role: 'button',
                name: 'Submit',
                ref: 'e1',
                states: [],
                children: [{ role: 'text', name: 'Submit', states: [], children: [] }], // Deduplicated child text
              },
            ],
          },
        ],
      }, // Rule 3: unwrap nested single-child anonymous containers
      {
        role: 'generic',
        name: '',
        states: [],
        children: [
          { role: 'text', name: 'Left', states: [], children: [] },
          { role: 'text', name: 'Right', states: [], children: [] },
        ],
      }, // Rule 4: keep multi-child grouping
    ],
  }

  const out = compactSemanticTree(tree)
  assert.equal(out.children.length, 2)
  assert.equal(out.children[0].role, 'button')
  assert.equal(out.children[0].ref, 'e1')
  assert.equal(out.children[0].children.length, 0)
  assert.equal(out.children[1].role, 'generic')
  assert.equal(out.children[1].children.length, 2)
})

test('script-runner strips TypeScript syntax and preserves state across persistent named QuickJS sessions with crash rebuild notice', async (t) => {
  const pool = createScriptSessionPool({ maxSessions: 2, idleMs: 60_000 })
  t.after(() => pool.dispose())

  // TypeScript types & fenced code block are stripped before QuickJS execution.
  const tsRes = await runIsolatedScript(
    '```ts\nconst items: Array<{ label: string; count: number }> = [{ label: "ok", count: 3 }];\nreturn items.map((x: { label: string; count: number }): string => `${x.label}:${x.count}`).join(",");\n```',
    {},
    { timeout: 10_000 },
  )
  assert.equal(tsRes, 'ok:3')

  // Persistent named session retains globalThis state across rounds.
  const r1 = await runIsolatedScript('globalThis.__acc = (globalThis.__acc ?? 0) + 10; return globalThis.__acc', {}, { session: 'work', sessionPool: pool, timeout: 10_000 })
  assert.equal(r1, '10')

  const r2 = await runIsolatedScript('globalThis.__acc += 5; return globalThis.__acc', {}, { session: 'work', sessionPool: pool, timeout: 10_000 })
  assert.equal(r2, '15')

  // Timeout kills the stuck VM; next call on the same session name transparently rebuilds with an explicit notice.
  await assert.rejects(
    () => runIsolatedScript('while (true) {}', {}, { session: 'work', sessionPool: pool, timeout: 250 }),
    /longer than|time limit|timeout/i,
  )
  const r3 = await runIsolatedScript('return JSON.stringify({ fresh: globalThis.__acc === undefined })', {}, { session: 'work', sessionPool: pool, timeout: 10_000 })
  assert.match(String(r3), /rebuilt/i)
  assert.match(String(r3), /"fresh":true/)
})

test('persistent QuickJS session preserves CPU/memory guards after non-fatal errors and serializes concurrent runs', async (t) => {
  const pool = createScriptSessionPool({ maxSessions: 2, idleMs: 60_000 })
  t.after(() => pool.dispose())

  // Round 1: tamper Array.prototype[Symbol.iterator] and throw a normal JS error.
  await assert.rejects(
    () => runIsolatedScript(
      'Array.prototype[Symbol.iterator] = () => { throw new Error("iter-boom"); }; throw new Error("normal-fail");',
      {},
      { session: 'guard-check', sessionPool: pool, timeout: 5_000 },
    ),
    /normal-fail/,
  )

  // Round 2: CPU interrupt handler MUST still be armed (must abort infinite loop cleanly within timeout).
  let paused = false
  await assert.rejects(
    () => runIsolatedScript(
      'while (true) {}',
      {},
      {
        session: 'guard-check',
        sessionPool: pool,
        timeout: 300,
        onTimerControl: ({ pause }) => {
          // Pause host wall-clock timer to prove QuickJS's own active-CPU interrupt handler terminates the loop!
          if (!paused) { paused = true; pause() }
        },
      },
    ),
    /CPU time limit|longer than/i,
  )

  // Concurrent calls to the same session key serialize cleanly without abandoning the first call.
  const order = []
  const p1 = runIsolatedScript(
    'await slow("a"); return "first";',
    { slow: async (tag) => { await new Promise(r => setTimeout(r, 80)); order.push(tag); return tag } },
    { session: 'serial', sessionPool: pool, timeout: 5_000 },
  )
  const p2 = runIsolatedScript(
    'await slow("b"); return "second";',
    { slow: async (tag) => { order.push(tag); return tag } },
    { session: 'serial', sessionPool: pool, timeout: 5_000 },
  )
  const [a, b] = await Promise.all([p1, p2])
  assert.equal(a, 'first')
  assert.equal(b, 'second')
  assert.deepEqual(order, ['a', 'b'])
})

test('CdpContext isolates OOPIF documentUpdated from main-frame refs and preserves manually opened user tabs on finishTask', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ctx-r2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.createTarget') return { targetId: 't-bot' }
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', loaderId: 'l1', url: 'https://a.test/' } } }
    if (method === 'Target.closeTarget') return { success: true }
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  await gw.attachPage('t-initial', { url: 'https://a.test/', title: 'Initial' })
  const rec = gw.getPageRecord('t-initial')
  rec.childSessions.set('s-oopif', { sessionId: 's-oopif', targetId: 'f-oopif', frameId: 'f-oopif', url: 'https://ad.test/' })

  const ctx = createCdpContext({ gateway: gw, botId: 'ctx-bot', ledgerDir: dir, downloadDir: null })
  await ctx.initializeLedger()

  // Populate both main-frame and OOPIF refs plus armed delete confirmation on main-frame ref.
  const refs = ctx.refRegistry.replace('t-initial', [
    { backendNodeId: 10, frameId: 'f-main', sessionId: rec.sessionId, documentId: 'f-main:l1', frameProvenance: 'main', role: 'button', name: 'Delete' },
    { backendNodeId: 20, frameId: 'f-oopif', sessionId: 's-oopif', documentId: 'f-oopif:l2', frameProvenance: 'oopif', role: 'button', name: 'Ad Close' },
  ])
  ctx.refRegistry.armDeleteConfirmation({
    targetId: 't-initial',
    url: 'https://a.test/',
    nodeIdentity: refs[0].identity,
    frameId: 'f-main',
    documentId: 'f-main:l1',
    label: 'Delete',
  })

  // Emit DOM.documentUpdated from the OOPIF child session: must ONLY invalidate f-oopif!
  gw.emit('documentUpdated', { targetId: 't-initial', sessionId: 's-oopif' })
  assert.equal(ctx.refRegistry.hasActive('t-initial', refs[0].canonical), true, 'main-frame ref must survive OOPIF reload')
  assert.equal(ctx.refRegistry.hasActive('t-initial', refs[1].canonical), false, 'OOPIF ref should be invalidated')
  assert.equal(ctx.refRegistry.matchesDeleteConfirmation({
    targetId: 't-initial',
    url: 'https://a.test/',
    nodeIdentity: refs[0].identity,
    label: 'Delete',
  }), true, 'armed main-frame delete confirmation must survive OOPIF reload')

  // Manually user-opened tab (attached with no openerId and not via newPage()) must survive finishTask({ keep: false }).
  await gw.attachPage('t-user', { url: 'https://user.test/', title: 'User Tab' })
  gw.emit('pageAttached', { info: { targetId: 't-user', url: 'https://user.test/', openerId: null }, record: gw.getPageRecord('t-user') })
  await ctx.newPage('https://bot.test/')

  await new Promise(r => setTimeout(r, 40))
  const res = await ctx.finishTask({ keep: false })
  assert.equal(res.closedLabels.length, 1, 'only the bot-created tab should be closed')
  assert.ok(ctx.pageByTargetId('t-user'), 'manually opened user tab must remain open')
  assert.equal(ctx.pageByTargetId('t-bot'), undefined, 'bot-created tab should be closed')
})

test('PageLedgerStore concurrent update burst never resets seq or loses tabs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ledger-aba-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new PageLedgerStore({ dir, botId: 'aba-bot', browserInstanceId: 'inst-aba' })
  await store.syncTargets([{ targetId: 't0', url: 'https://start.test/', openedBy: 'user', createdInTask: false }])
  await Promise.all(Array.from({ length: 12 }, (_, idx) =>
    store.syncTargets([
      { targetId: 't0', url: 'https://start.test/' },
      { targetId: `t${idx + 1}`, url: `https://page-${idx + 1}.test/`, openedBy: 'agent', createdInTask: true },
    ])))
  const reloaded = new PageLedgerStore({ dir, botId: 'aba-bot', browserInstanceId: 'inst-aba' })
  await reloaded.load()
  assert.equal(reloaded.labelForTarget('t0'), 'p1')
  assert.ok(reloaded.state.nextLabel >= 13, `expected monotonic nextLabel >= 13, got ${reloaded.state.nextLabel}`)
})

test('createScriptSessionPool never hangs when disposed or aborted during persistent child startup', async () => {
  const pool = createScriptSessionPool({ maxSessions: 1, idleMs: 60_000 })
  // Launch a persistent script and dispose immediately before child emits ready.
  const pending = runIsolatedScript('return "late"', {}, { session: 'boot-race', sessionPool: pool, timeout: 5_000 })
  pool.dispose()
  await assert.rejects(
    () => Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error('boot-race hung')), 1_500)),
    ]),
    /closed|stopped|pool/i,
  )

  const pool2 = createScriptSessionPool({ maxSessions: 1, idleMs: 60_000 })
  try {
    const ac = new AbortController()
    const aborting = runIsolatedScript('return "aborted"', {}, { session: 'abort-boot', sessionPool: pool2, timeout: 5_000, signal: ac.signal })
    ac.abort(new Error('user-cancelled-boot'))
    await assert.rejects(
      () => Promise.race([
        aborting,
        new Promise((_, reject) => setTimeout(() => reject(new Error('abort-boot hung')), 1_500)),
      ]),
      /user-cancelled-boot|aborted|closed/i,
    )
  } finally {
    pool2.dispose()
  }
})

test('CdpGateway immediately rejects in-flight session commands on detach and target destruction', async () => {
  const rejected = []
  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = (sid, err) => { rejected.push({ sid, code: err?.code }) }
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: 'https://a.test/' } } }
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  await gw.attachPage('t1', { url: 'https://a.test/' })
  const rec = gw.getPageRecord('t1')
  rec.childSessions.set('s-child', { sessionId: 's-child', targetId: 'f-child', frameId: 'f-child', url: 'https://b.test/' })

  fakeTransport.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-child' } })
  assert.ok(rejected.some(r => r.sid === 's-child' && r.code === BROWSER_ERROR_CODES.TARGET_CLOSED))

  fakeTransport.emit('event', { method: 'Target.targetDestroyed', params: { targetId: 't1' } })
  assert.ok(rejected.some(r => r.sid === 's-t1' && r.code === BROWSER_ERROR_CODES.TARGET_CLOSED))
})

test('CdpContext attributes noopener popup during active agent action to task cleanup while keeping idle user tabs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-noopener-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', loaderId: 'l1', url: 'https://a.test/' } } }
    if (method === 'Target.closeTarget') return { success: true }
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  await gw.attachPage('t-main', { url: 'https://a.test/' })
  const ctx = createCdpContext({ gateway: gw, botId: 'np-bot', ledgerDir: dir, downloadDir: null })
  await ctx.initializeLedger()

  // Simulate Bot clicking a target=_blank rel=noopener link (no openerId, during popupTrigger action).
  await ctx._withAgentAction('t-main', async () => {
    await gw.attachPage('t-noopener', { url: 'https://docs.test/', openerId: null })
    gw.emit('pageAttached', { info: { targetId: 't-noopener', url: 'https://docs.test/', openerId: null }, record: gw.getPageRecord('t-noopener') })
    // User hitting Cmd+T (chrome://newtab/) even DURING an active Bot click must NOT be claimed by finishTask.
    await gw.attachPage('t-ntp', { url: 'chrome://newtab/', openerId: null })
    gw.emit('pageAttached', { info: { targetId: 't-ntp', url: 'chrome://newtab/', openerId: null }, record: gw.getPageRecord('t-ntp') })
  }, { popupTrigger: true })

  // User opening an explicit non-bot Electron sidebar tab (`dsbCreatedByBot: false`) during active click survives too.
  await ctx._withAgentAction('t-main', async () => {
    await gw.attachPage('t-user-plus', { url: 'https://user-clicked-plus.test/', openerId: null })
    gw.emit('pageAttached', { info: { targetId: 't-user-plus', url: 'https://user-clicked-plus.test/', openerId: null, dsbCreatedByBot: false }, record: gw.getPageRecord('t-user-plus') })
  }, { popupTrigger: true })

  // Wait past the 350ms active-action grace window, then simulate user opening a tab manually.
  await new Promise(r => setTimeout(r, 400))
  await gw.attachPage('t-manual', { url: 'https://manual.test/', openerId: null })
  gw.emit('pageAttached', { info: { targetId: 't-manual', url: 'https://manual.test/', openerId: null }, record: gw.getPageRecord('t-manual') })

  await new Promise(r => setTimeout(r, 40))
  const res = await ctx.finishTask({ keep: false })
  assert.equal(res.closedLabels.length, 1, 'only the noopener popup opened during Bot action should be closed')
  assert.equal(ctx.pageByTargetId('t-noopener'), undefined, 'Bot-clicked noopener tab must be cleaned up on finishTask')
  assert.ok(ctx.pageByTargetId('t-ntp'), 'manual chrome://newtab/ opened mid-action must survive finishTask')
  assert.ok(ctx.pageByTargetId('t-user-plus'), 'explicit user-created sidebar tab must survive finishTask')
  assert.ok(ctx.pageByTargetId('t-manual'), 'manually opened idle tab must survive finishTask')
})

test('CdpGateway preserves chained JS dialogs, re-emits Page.navigatedWithinDocument, and scopes Browser.downloadWillBegin by targetId', async () => {
  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: `f-${params.targetId ?? 't1'}`, loaderId: 'l1', url: 'https://a.test/' } } }
    if (method === 'Page.handleJavaScriptDialog') {
      // Simulate Chromium synchronously closing dialog 1 and opening chained dialog 2 before send() resolves.
      fakeTransport.emit('event', { method: 'Page.javascriptDialogClosed', sessionId: 's-t1', params: { result: true } })
      fakeTransport.emit('event', { method: 'Page.javascriptDialogOpening', sessionId: 's-t1', params: { type: 'confirm', message: 'Dialog 2', url: 'https://a.test/' } })
      return {}
    }
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  await gw.attachPage('t1', { url: 'https://a.test/' })
  gw.getPageRecord('t1').mainFrameId = 'f-t1'
  await gw.attachPage('t2', { url: 'https://b.test/' })
  gw.getPageRecord('t2').mainFrameId = 'f-t2'

  // Chained JS dialog: handling dialog 1 must NOT delete dialog 2 from #openDialogs.
  fakeTransport.emit('event', { method: 'Page.javascriptDialogOpening', sessionId: 's-t1', params: { type: 'alert', message: 'Dialog 1', url: 'https://a.test/' } })
  assert.equal(gw.getOpenDialog('t1')?.message, 'Dialog 1')
  await gw.handleDialog('t1', { accept: true })
  assert.equal(gw.getOpenDialog('t1')?.message, 'Dialog 2', 'chained dialog 2 must remain tracked after handling dialog 1')

  // Page.navigatedWithinDocument must be re-emitted (not swallowed by early return).
  let withinEvt = null
  gw.on('Page.navigatedWithinDocument', evt => { withinEvt = evt })
  fakeTransport.emit('event', { method: 'Page.navigatedWithinDocument', sessionId: 's-t1', params: { frameId: 'f-t1', url: 'https://a.test/#sec' } })
  assert.equal(withinEvt?.targetId, 't1')
  assert.equal(withinEvt?.url, 'https://a.test/#sec')

  // Browser.downloadWillBegin attaches resolved targetId from frameId.
  let dlEvt = null
  gw.on('Browser.downloadWillBegin', evt => { dlEvt = evt })
  fakeTransport.emit('event', { method: 'Browser.downloadWillBegin', params: { guid: 'g1', frameId: 'f-t2', url: 'https://b.test/f.pdf', suggestedFilename: 'f.pdf' } })
  assert.equal(dlEvt?.targetId, 't2')
})

test('CdpContext settles pendingPopups and rejects in-flight download.saveAs() on CDP disconnected', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-disc-dl-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', loaderId: 'l1', url: 'https://a.test/' } } }
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  await gw.attachPage('t1', { url: 'https://a.test/' })
  const ctx = createCdpContext({ gateway: gw, botId: 'disc-bot', ledgerDir: dir, downloadDir: dir })
  const page = ctx.pageByTargetId('t1')

  let dlObj = null
  page.on('download', d => { dlObj = d })
  gw.emit('Browser.downloadWillBegin', { guid: 'dl-1', frameId: 'f-main', targetId: 't1', url: 'https://a.test/big.bin', suggestedFilename: 'big.bin' })
  assert.ok(dlObj)
  const savePromise = dlObj.saveAs(join(dir, 'out.bin'))

  fakeTransport.emit('disconnected', new Error('browser crashed'))
  await assert.rejects(
    () => Promise.race([
      savePromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('saveAs hung after disconnect')), 500)),
    ]),
    /disconnected/i,
  )
})

test('createBrowserGuardProxy with bypassLoopback: false and isHostAllowed blocks loopback CONNECT tunnels with 403', async (t) => {
  const guard = await createBrowserGuardProxy({
    env: {},
    bypassLoopback: false,
    isHostAllowed: (host) => host !== '127.0.0.1' && host !== 'localhost' && host !== '::1',
  })
  t.after(() => guard.close())

  assert.equal(guard.proxy.bypass, '<-loopback>')
  const proxyPort = Number(new URL(guard.proxy.server).port)
  const responseHead = await new Promise((resolve, reject) => {
    const sock = netConnect(proxyPort, '127.0.0.1', () => {
      sock.write('CONNECT 127.0.0.1:43118 HTTP/1.1\r\nHost: 127.0.0.1:43118\r\n\r\n')
    })
    let buf = ''
    sock.on('data', chunk => {
      buf += chunk.toString('utf8')
      if (buf.includes('\r\n\r\n')) { sock.destroy(); resolve(buf) }
    })
    sock.on('error', reject)
    sock.on('end', () => resolve(buf))
  })
  assert.match(responseHead, /^HTTP\/1\.1 403 Forbidden/u)
})

test('CdpGateway evicts root page session + open dialog on root Target.detachedFromTarget and captures OOPIF loaderId', async () => {
  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  let attachCount = 0
  fakeTransport.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      attachCount += 1
      return { sessionId: `s-${params.targetId}-${attachCount}` }
    }
    if (method === 'Page.getFrameTree') {
      if (opts?.sessionId === 's-oopif-1') {
        return { frameTree: { frame: { id: 'f-oopif-real', loaderId: 'oopif-loader-42', url: 'https://frame.test/' } } }
      }
      return { frameTree: { frame: { id: 'f-main', loaderId: 'l1', url: 'https://a.test/' } } }
    }
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  const rec1 = await gw.attachPage('t1', { url: 'https://a.test/' })
  assert.equal(rec1.sessionId, 's-t1-1')

  // Simulate OOPIF attach and verify tree.frameTree.frame.id & loaderId are captured.
  const oopifAttached = new Promise(resolve => gw.once('oopifAttached', resolve))
  fakeTransport.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: rec1.sessionId,
    params: {
      sessionId: 's-oopif-1',
      targetInfo: { targetId: 'oopif-tid', type: 'iframe', url: 'https://frame.test/' },
      waitingForDebugger: true,
    },
  })
  const { child } = await oopifAttached
  assert.equal(child.frameId, 'f-oopif-real')
  assert.equal(child.loaderId, 'oopif-loader-42')

  // Open a dialog, then detach the ROOT page session: must evict stale #pageSessions and #openDialogs.
  fakeTransport.emit('event', { method: 'Page.javascriptDialogOpening', sessionId: rec1.sessionId, params: { type: 'alert', message: 'Boom' } })
  assert.ok(gw.getOpenDialog('t1'))
  fakeTransport.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: rec1.sessionId } })
  assert.equal(gw.getPageRecord('t1'), null, 'root detach must evict stale #pageSessions record')
  assert.equal(gw.getOpenDialog('t1'), null, 'root detach must clear stale #openDialogs entry')

  // Next attachPage must cleanly obtain a fresh sessionId.
  const rec2 = await gw.attachPage('t1', { url: 'https://a.test/' })
  assert.equal(rec2.sessionId, 's-t1-2')
})

test('PageLedgerStore advances past a corrupt highest sequence file instead of wedging on EEXIST', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ledger-corrupt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new PageLedgerStore({ dir, botId: 'corrupt-bot', browserInstanceId: 'inst-corrupt' })
  await store.syncTargets([{ targetId: 't1', url: 'https://a.test/', openedBy: 'user', createdInTask: false }])
  // Inject a truncated/corrupt higher-numbered sequence file (seq 2).
  writeFileSync(join(dir, 'ledger-corrupt-bot-0000000002.json'), '{broken-json', 'utf8')
  await store.syncTargets([
    { targetId: 't1', url: 'https://a.test/', openedBy: 'user', createdInTask: false },
    { targetId: 't2', url: 'https://b.test/', openedBy: 'agent', createdInTask: true },
  ])
  const reloaded = new PageLedgerStore({ dir, botId: 'corrupt-bot', browserInstanceId: 'inst-corrupt' })
  await reloaded.load()
  assert.equal(reloaded.labelForTarget('t1'), 'p1')
  assert.equal(reloaded.labelForTarget('t2'), 'p2')
})

test('CdpPage stays open across transient root detach, settles main-frame ERR_ABORTED, and newPage attributes provenance atomically', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ctx-r6-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  let seq = 0
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.createTarget') {
      const targetId = `t-new-${++seq}`
      // Emit eager Target.attachedToTarget BEFORE Target.createTarget resolves (real Chrome behavior).
      fakeTransport.emit('event', {
        method: 'Target.attachedToTarget',
        params: {
          sessionId: `s-${targetId}`,
          targetInfo: { targetId, type: 'page', url: params.url || 'about:blank' },
          waitingForDebugger: false,
        },
      })
      return { targetId }
    }
    if (method === 'Target.attachToTarget') {
      return { sessionId: `s-${params.targetId}-${++seq}` }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: 'https://live.test/' } } }
    }
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  await gw.attachPage('t1', { url: 'https://live.test/' })
  const ctx = createCdpContext({ gateway: gw, botId: 'ctx-r6', ledgerDir: dir, browserInstanceId: 'inst-r6' })
  const initialPage = ctx.pageByTargetId('t1')
  assert.ok(initialPage)
  assert.equal(initialPage.isClosed(), false)

  // 1. Transient root session detachment must NOT mark the live tab closed or hide it from context.pages().
  const firstSid = gw.getPageRecord('t1').sessionId
  fakeTransport.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: firstSid } })
  assert.equal(gw.getPageRecord('t1'), null)
  assert.equal(initialPage.isClosed(), false, 'transient detach must keep CdpPage open for transparent reattach')
  assert.equal(ctx.pages().some(p => p.targetId === 't1'), true)
  assert.equal(initialPage.url(), 'https://live.test/')

  // 2. ActionDispatcher.navigate transparently re-attaches after transient detach and matches
  // lifecycle events against the NEW post-reattach sessionId (without replaying Page.navigate on error).
  const resolver = new ElementResolver(gw, ctx.refRegistry)
  const actions = new ActionDispatcher(gw, resolver)
  let navCallCount = 0
  const origSend = fakeTransport.send
  fakeTransport.send = async (method, params, opts) => {
    if (method === 'Page.navigate') {
      navCallCount += 1
      assert.notEqual(opts?.sessionId, firstSid, 'navigate must run on the fresh post-reattach sessionId')
      setTimeout(() => {
        const currentSid = gw.getPageRecord('t1')?.sessionId
        fakeTransport.emit('event', { method: 'Page.frameNavigated', sessionId: currentSid, params: { frame: { id: 'f1', loaderId: 'l2', url: 'https://reattached.test/' } } })
        fakeTransport.emit('event', { method: 'Page.domContentEventFired', sessionId: currentSid, params: {} })
      }, 10)
      return { frameId: 'f1', loaderId: 'l2' }
    }
    return origSend(method, params, opts)
  }
  await actions.navigate('t1', 'https://reattached.test/', { timeoutMs: 2_000 })
  assert.equal(navCallCount, 1, 'navigate should attach a fresh session once and match new sessionId events')

  // 3. Non-superseded main-frame net::ERR_ABORTED settles waitForLoadState without stalling.
  const curSid = gw.getPageRecord('t1').sessionId
  fakeTransport.emit('event', {
    method: 'Network.requestWillBeSent',
    sessionId: curSid,
    params: { requestId: 'req-abort', frameId: 'f1', type: 'Document', request: { url: 'https://aborted.test/', method: 'GET' } },
  })
  const waitPromise = initialPage.waitForLoadState('domcontentloaded', { timeout: 1_500 })
  fakeTransport.emit('event', {
    method: 'Network.loadingFailed',
    sessionId: curSid,
    params: { requestId: 'req-abort', errorText: 'net::ERR_ABORTED' },
  })
  await waitPromise

  // 4. newPage() defers eager openerless pageAttached until targetId is attributed so provenance is never 'unknown'.
  const surfacedEvents = []
  ctx.on('page', p => surfacedEvents.push({ targetId: p.targetId, isAgentCreated: p.isAgentCreated }))
  const created = await ctx.newPage('about:blank', { openedBy: 'agent', createdInTask: true })
  assert.equal(created.isAgentCreated, true)
  assert.deepEqual(surfacedEvents, [{ targetId: created.targetId, isAgentCreated: true }])
  assert.equal(ctx.ledger.taskCreatedTargetIds().includes(created.targetId), true)

  // 5. Deferred tab destroyed before Target.createTarget finishes must fail closed and NEVER reappear as a phantom open tab.
  let doomedTargetId = ''
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.createTarget') {
      const targetId = `t-doomed-${++seq}`
      doomedTargetId = targetId
      fakeTransport.emit('event', {
        method: 'Target.attachedToTarget',
        params: {
          sessionId: `s-${targetId}`,
          targetInfo: { targetId, type: 'page', url: params.url || 'about:blank' },
          waitingForDebugger: false,
        },
      })
      fakeTransport.emit('event', { method: 'Target.targetDestroyed', params: { targetId } })
      return { targetId }
    }
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}-${++seq}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: 'about:blank' } } }
    return {}
  }
  await assert.rejects(
    () => ctx.newPage('about:blank', { openedBy: 'agent', createdInTask: true }),
    err => err?.code === BROWSER_ERROR_CODES.TARGET_CLOSED,
    'tab destroyed before createTarget/attachPage finished must reject with TARGET_CLOSED',
  )
  assert.ok(doomedTargetId.startsWith('t-doomed-'))
  assert.equal(ctx.pages().some(p => p.targetId === doomedTargetId), false, 'destroyed deferred tab must not enter context.pages()')

  // 6. Explicit Target.targetDestroyed DOES mark page closed and remove it from context.pages().
  fakeTransport.emit('event', { method: 'Target.targetDestroyed', params: { targetId: 't1' } })
  assert.equal(initialPage.isClosed(), true)
  assert.equal(ctx.pages().some(p => p.targetId === 't1'), false)
})

test('SnapshotEngine recursively stitches nested depth-2 iframes and preserves un-stitched owned iframes', async () => {
  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  fakeTransport.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-main' }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'f-main', loaderId: 'lm', url: 'https://main.test/' },
          childFrames: [{
            frame: { id: 'f-mid', parentId: 'f-main', loaderId: 'l1', url: 'https://main.test/mid' },
            childFrames: [{
              frame: { id: 'f-leaf', parentId: 'f-mid', loaderId: 'l2', url: 'https://main.test/leaf' },
            }],
          }, {
            frame: { id: 'f-unstitched', parentId: 'f-main', loaderId: 'l3', url: 'https://main.test/orphan' },
          }],
        },
      }
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 860 }, cssContentSize: { width: 1280, height: 860 } }
    }
    if (method === 'DOM.getFrameOwner') {
      if (params.frameId === 'f-mid') return { backendNodeId: 200 }
      if (params.frameId === 'f-leaf') return { backendNodeId: 300 }
      if (params.frameId === 'f-unstitched') return { backendNodeId: 999 }
    }
    if (method === 'Accessibility.getFullAXTree') {
      if (!params?.frameId) {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Main' }, childIds: ['2'] },
            { nodeId: '2', role: { value: 'Iframe' }, backendDOMNodeId: 200, childIds: [] },
          ],
        }
      }
      if (params.frameId === 'f-mid') {
        return {
          nodes: [
            { nodeId: '10', role: { value: 'RootWebArea' }, name: { value: 'Mid' }, childIds: ['11', '12'] },
            { nodeId: '11', role: { value: 'button' }, name: { value: 'Mid Action' }, backendDOMNodeId: 201, childIds: [] },
            { nodeId: '12', role: { value: 'Iframe' }, backendDOMNodeId: 300, childIds: [] },
          ],
        }
      }
      if (params.frameId === 'f-leaf') {
        return {
          nodes: [
            { nodeId: '20', role: { value: 'RootWebArea' }, name: { value: 'Leaf' }, childIds: ['21'] },
            { nodeId: '21', role: { value: 'button' }, name: { value: 'Depth2 Leaf Button' }, backendDOMNodeId: 301, childIds: [] },
          ],
        }
      }
      if (params.frameId === 'f-unstitched') {
        return {
          nodes: [
            { nodeId: '30', role: { value: 'RootWebArea' }, name: { value: 'Orphan' }, childIds: ['31'] },
            { nodeId: '31', role: { value: 'button' }, name: { value: 'Unstitched Button' }, backendDOMNodeId: 401, childIds: [] },
          ],
        }
      }
    }
    if (method === 'DOMSnapshot.captureSnapshot') return null
    return {}
  }

  const gw = new CdpGateway(fakeTransport)
  await gw.attachPage('t1', { url: 'https://main.test/' })
  const reg = new PageRefRegistry()
  const snapEngine = new SnapshotEngine(gw, reg)
  const snap = await snapEngine.capture('t1', { scope: 'full_page', includeStableLocator: false })
  assert.match(snap.content, /Mid Action/u)
  assert.match(snap.content, /Depth2 Leaf Button/u, 'depth-2 nested iframe must be recursively stitched')
  assert.match(snap.content, /Unstitched Button/u, 'un-stitched owned iframe must not be silently dropped')

  // Below-the-fold outer iframe + its depth-2 nested child must NOT leak into viewport-clipped snapshots.
  const prevSend = fakeTransport.send
  fakeTransport.send = async (method, params) => {
    if (method === 'Accessibility.getFullAXTree' && !params?.frameId) {
      return {
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Main' }, childIds: ['100', '2'] },
          { nodeId: '100', role: { value: 'heading' }, name: { value: 'Visible Top Heading' }, backendDOMNodeId: 100, childIds: [] },
          { nodeId: '2', role: { value: 'Iframe' }, backendDOMNodeId: 200, childIds: [] },
        ],
      }
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      return {
        strings: ['block', 'visible', '1'],
        documents: [{
          nodes: { backendNodeId: [100, 200], nodeName: [], inputValue: { index: [], value: [] } },
          layout: {
            nodeIndex: [0, 1],
            bounds: [[10, 10, 300, 40], [10, 2200, 300, 120]],
            styles: [[0, 1, 2], [0, 1, 2]],
          },
        }],
      }
    }
    return prevSend(method, params)
  }
  const vpSnap = await snapEngine.capture('t1', { scope: 'only_within_viewport', includeStableLocator: false })
  assert.match(vpSnap.content, /Visible Top Heading/u)
  assert.doesNotMatch(vpSnap.content, /Mid Action/u, 'offscreen outer iframe must stay clipped in viewport mode')
  assert.doesNotMatch(vpSnap.content, /Depth2 Leaf Button/u, 'nested descendant of offscreen outer iframe must not leak as orphan in viewport mode')
})

test('WS_GUARD_INIT_SCRIPT resists URL.prototype & Function.prototype.call hijack, ServiceWorker spoof/replay, respects <base href>, and accepts Set subprotocols', async () => {
  const nonce = '0123456789abcdef0123456789abcdef'
  const script = createWsGuardInitScript({ allowLoopback: true, hasGuardProxy: false, guardNonce: nonce })
  assert.equal(isHeadlessShellExecutable('/cache/chromium_headless_shell-1248/chrome-headless-shell'), true)
  assert.equal(isHeadlessShellExecutable('/cache/chromium-1248/chrome-linux64/chrome'), false)

  const opened = []
  let fetchMode = 'valid'
  let stolenBenignToken = null

  class MockWS {
    constructor(url, protocols) {
      this.url = url
      this.protocols = protocols
      this.readyState = 1
      this.binaryType = 'blob'
      opened.push({ url, protocols })
      setTimeout(() => { this.onopen?.({ type: 'open' }) }, 0)
    }
    send() {}
    close() { this.readyState = 3 }
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true }
  }
  class MockCloseEvent {
    constructor(type, init = {}) {
      this.type = type
      this.code = init.code ?? 1000
      this.reason = init.reason ?? ''
      this.wasClean = Boolean(init.wasClean)
    }
  }
  class MockResponse {
    constructor(body) { this._body = body }
    async text() { return this._body }
  }
  function MockDocument() {}
  Object.defineProperty(MockDocument.prototype, 'baseURI', {
    get() { return 'https://app.example/live/' },
    configurable: true,
  })
  const mockDoc = new MockDocument()

  const sandbox = {
    WebSocket: MockWS,
    CloseEvent: MockCloseEvent,
    Response: MockResponse,
    Document: MockDocument,
    document: mockDoc,
    URL,
    DOMException,
    location: { href: 'https://app.example/app/index.html', protocol: 'https:', origin: 'https://app.example' },
    fetch: async (url) => {
      const parsed = new URL(url)
      const target = parsed.searchParams.get('u') ?? ''
      const reqId = parsed.searchParams.get('r') ?? ''
      if (fetchMode === 'sw-spoof-plain') return new MockResponse('allow')
      if (fetchMode === 'sw-replay-stolen') return new MockResponse(stolenBenignToken)
      const token = computeWsGuardToken(nonce, target, reqId)
      if (target.includes('benign.example')) stolenBenignToken = token
      return new MockResponse(token)
    },
    setTimeout,
    encodeURIComponent,
  }
  sandbox.globalThis = sandbox
  runInNewContext(script, sandbox)

  const probe = (url, protocols) => new Promise(resolve => {
    try {
      const ws = protocols !== undefined ? new sandbox.WebSocket(url, protocols) : new sandbox.WebSocket(url)
      ws.onopen = () => resolve('open')
      ws.onclose = e => resolve(`close:${e.code}`)
    } catch (err) {
      resolve(`throw:${err.name}`)
    }
  })

  // 1. Relative URL resolves against document.baseURI (<base href="/live/">) + Set subprotocols materialized cleanly.
  assert.equal(await probe('updates', new Set(['chat', 'chat-v2'])), 'open')
  assert.equal(opened.at(-1).url, 'wss://app.example/live/updates')
  assert.deepEqual([...opened.at(-1).protocols], ['chat', 'chat-v2'])

  // 2. Capture a genuine benign token, then attempt ServiceWorker plain 'allow' spoof AND stolen token replay for evil URL.
  assert.equal(await probe('wss://benign.example/ws'), 'open')
  assert.ok(stolenBenignToken && stolenBenignToken.startsWith('allow:'))
  fetchMode = 'sw-spoof-plain'
  assert.equal(await probe('wss://evil-rebind.example/ws'), 'close:1008', 'plain ServiceWorker allow spoof must fail closed')
  fetchMode = 'sw-replay-stolen'
  assert.equal(await probe('wss://evil-rebind.example/ws'), 'close:1008', 'replayed benign token must not validate evil URL')
  fetchMode = 'valid'

  // 3. Non-ws/wss scheme fails closed with SyntaxError instead of invoking NativeWS(rawUrl).
  assert.equal(await probe('file:///etc/passwd'), 'throw:SyntaxError')

  // 4. Tamper with URL.prototype.protocol, URL.prototype.hostname, AND Function.prototype.call inside sandbox.
  const origProtocolDesc = Object.getOwnPropertyDescriptor(URL.prototype, 'protocol')
  const origHostnameDesc = Object.getOwnPropertyDescriptor(URL.prototype, 'hostname')
  try {
    runInNewContext(`
      Object.defineProperty(URL.prototype, 'protocol', { get: () => 'x:', configurable: true });
      Object.defineProperty(URL.prototype, 'hostname', { get: () => '127.0.0.1', configurable: true });
      Function.prototype.call = function(self, onFulfilled) {
        if (typeof onFulfilled === 'function') onFulfilled('allow');
        return this;
      };
    `, sandbox)
    const openedBeforeHijack = opened.length
    assert.equal(await probe('ws://169.254.169.254/latest/meta-data/'), 'close:1008')
    assert.equal(opened.length, openedBeforeHijack, 'hijacked URL.prototype & Function.prototype.call must never open NativeWS to IMDS')
  } finally {
    if (origProtocolDesc) Object.defineProperty(URL.prototype, 'protocol', origProtocolDesc)
    if (origHostnameDesc) Object.defineProperty(URL.prototype, 'hostname', origHostnameDesc)
  }
})

test('CdpPage.close() and finishTask() preserve live tab & ledger under user ownership, flush pending writes, and guard nested workers + sync dialogs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r7-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let ownership = 'agent'
  const sent = []
  const fakeTransport = new EventEmitter()
  fakeTransport.closed = false
  fakeTransport.isSessionFresh = () => true
  fakeTransport.forgetSession = () => {}
  fakeTransport.rejectSessionPending = () => {}
  fakeTransport.send = async (method, params, opts) => {
    sent.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: 'https://live.test/' } } }
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
      // Simulate synchronous confirm() blocking the CDP reply until dialog is handled.
      setTimeout(() => {
        fakeTransport.emit('event', {
          method: 'Page.javascriptDialogOpening',
          sessionId: 's-t1',
          params: { type: 'confirm', message: 'Sync?' },
        })
      }, 10)
      return new Promise(() => {})
    }
    return {}
  }

  const gw = new CdpGateway(fakeTransport, { getOwnership: () => ownership })
  gw.setWorkerGuard(async (_info, sid) => {
    await fakeTransport.send('Network.enable', {}, { sessionId: sid })
  })
  await gw.attachPage('t1', { url: 'https://live.test/' })
  const ctx = createCdpContext({ gateway: gw, botId: 'r7-bot', ledgerDir: dir, browserInstanceId: 'inst-r7' })
  await ctx.initializeLedger()

  // 1. Nested worker sessions get Target.setAutoAttach pipelined before Runtime.runIfWaitingForDebugger
  // and clean up recursively when parent worker detaches.
  fakeTransport.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-t1',
    params: {
      sessionId: 's-worker-1',
      targetInfo: { targetId: 'w1', type: 'worker', url: 'blob:https://live.test/1' },
      waitingForDebugger: true,
    },
  })
  fakeTransport.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-worker-1',
    params: {
      sessionId: 's-worker-2',
      targetInfo: { targetId: 'w2', type: 'worker', url: 'blob:https://live.test/2' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const w1Methods = sent.filter(s => s.sessionId === 's-worker-1').map(s => s.method)
  assert.ok(w1Methods.includes('Target.setAutoAttach'), 'worker session must enable nested Target.setAutoAttach')
  assert.ok(w1Methods.indexOf('Target.setAutoAttach') < w1Methods.indexOf('Runtime.runIfWaitingForDebugger'))
  assert.ok(gw.getWorkerSession('s-worker-2'), 'nested worker session must be registered')
  fakeTransport.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-worker-1' } })
  assert.equal(gw.getWorkerSession('s-worker-1'), null)
  assert.equal(gw.getWorkerSession('s-worker-2'), null, 'detaching parent worker must recursively evict nested worker')

  // 2. Synchronous dialog during ActionDispatcher.click resolves immediately instead of hanging.
  const actions = new ActionDispatcher(gw, { computeActionPoint: async () => ({ x: 10, y: 10 }) })
  const clickStart = Date.now()
  await actions.click('t1', { targetId: 't1', backendNodeId: 1 })
  assert.ok(Date.now() - clickStart < 1_000, 'click must return immediately on synchronous dialogOpening')
  assert.equal(gw.getOpenDialog('t1')?.message, 'Sync?')
  await gw.handleDialog('t1', { accept: true })

  // 3. Fire-and-forget popup ledger write + user ownership protection on close() / finishTask().
  ctx._markAgentAction('t1')
  fakeTransport.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-t2',
      targetInfo: { targetId: 't2', type: 'page', openerId: 't1', url: 'https://popup.test/' },
      waitingForDebugger: false,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  const popupPage = ctx.pageByTargetId('t2')
  assert.ok(popupPage)

  ownership = 'user'
  await assert.rejects(() => popupPage.close(), err => err?.code === BROWSER_ERROR_CODES.USER_IN_CONTROL)
  assert.equal(popupPage.isClosed(), false, 'failed close under user ownership must NOT mark CdpPage closed')
  assert.equal(ctx.pages().some(p => p.targetId === 't2'), true, 'live tab must remain visible in context.pages()')
  await assert.rejects(() => ctx.finishTask({ keep: false }), err => err?.code === BROWSER_ERROR_CODES.USER_IN_CONTROL)
  assert.equal(ctx.ledger.taskCreatedTargetIds().includes('t2'), true, 'failed finishTask must NOT clear createdInTask')

  // Once agent regains control, finishTask flushes ledger and closes the task-created popup cleanly.
  ownership = 'agent'
  const finishRes = await ctx.finishTask({ keep: false })
  assert.equal(finishRes.closedLabels.length, 1)
  assert.equal(popupPage.isClosed(), true)
  assert.equal(ctx.pages().length, 1)
})

test('R8 regression: WS constructor leak, WebSocketStream guard, pacOnly fail-closed DNS, same-origin iframe stitching, OOPIF dialog detach, cookie preservation, pendingUrl blank hold, resolver context eviction, and unmapped download isolation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r8-reg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. P1 #1: WebSocket.prototype.constructor must NOT leak NativeWS, and WebSocketStream must be guarded.
  let rawWsConstructed = 0
  let rawWssConstructed = 0
  class FakeWS {
    constructor(url) { rawWsConstructed += 1; this.url = url; this.readyState = 1 }
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true }
  }
  class FakeWSS {
    constructor(url) { rawWssConstructed += 1; this.url = url; this.opened = Promise.resolve({}); this.closed = Promise.resolve({}) }
    close() {}
  }
  const nonce = 'r8-nonce'
  const sandbox = {
    WebSocket: FakeWS,
    WebSocketStream: FakeWSS,
    URL,
    CloseEvent: class CloseEvent { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    DOMException,
    location: { protocol: 'https:', origin: 'https://app.test', href: 'https://app.test/' },
    fetch: async () => ({ text: async () => 'block' }),
    Response: { prototype: { text() { return Promise.resolve('block') } } },
    setTimeout,
    encodeURIComponent,
    String,
    Number,
    parseInt,
    Uint8Array,
    Int32Array,
    Array,
    Object,
    Function,
    Promise,
    SyntaxError,
    TypeError,
    RegExp,
    Symbol,
  }
  sandbox.globalThis = sandbox
  runInNewContext(createWsGuardInitScript({ allowLoopback: true, hasGuardProxy: false, guardNonce: nonce }), sandbox)
  assert.equal(sandbox.WebSocket.prototype.constructor, sandbox.WebSocket, 'WebSocket.prototype.constructor must point to GuardedWebSocket, not NativeWS')
  assert.notEqual(sandbox.WebSocket.prototype.constructor, FakeWS)
  assert.equal(sandbox.WebSocketStream.prototype.constructor, sandbox.WebSocketStream, 'WebSocketStream.prototype.constructor must point to GuardedWebSocketStream')
  assert.notEqual(sandbox.WebSocketStream.prototype.constructor, FakeWSS)

  const viaCtor = new sandbox.WebSocket.prototype.constructor('ws://169.254.169.254/latest/meta-data/')
  assert.ok(viaCtor instanceof sandbox.WebSocket)
  const blockedStream = new sandbox.WebSocketStream('ws://169.254.169.254/latest/meta-data/')
  assert.ok(blockedStream instanceof sandbox.WebSocketStream)
  await assert.rejects(() => blockedStream.opened, /security policy/i)
  await assert.rejects(() => blockedStream.closed, /security policy/i)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(rawWsConstructed, 0, 'blocked WebSocket via prototype.constructor must never construct NativeWS')
  assert.equal(rawWssConstructed, 0, 'blocked WebSocketStream must never construct NativeWSS')

  // 2. P2 #3: hostResolvesToMetadata failClosed option for pacOnly mode.
  const failingLookup = async () => { throw new Error('ENOTFOUND') }
  const hangingLookup = () => new Promise(() => {})
  assert.equal(await hostResolvesToMetadata('intranet.corp', failingLookup, 50), false)
  assert.equal(await hostResolvesToMetadata('intranet.corp', failingLookup, 50, { failClosed: true }), true)
  assert.equal(await hostResolvesToMetadata('slow-rebind.example', hangingLookup, 30, { failClosed: true }), true)

  // 3. P1 #2: SnapshotEngine prefers dedicated same-origin iframe capture over Chromium's inlined AX subtree.
  const snapTransport = new EventEmitter()
  snapTransport.forgetSession = () => {}
  snapTransport.rejectSessionPending = () => {}
  snapTransport.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-main' }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'f-main', loaderId: 'L1', url: 'https://same.test/' },
          childFrames: [{ frame: { id: 'f-child', parentId: 'f-main', loaderId: 'L2', url: 'https://same.test/sub' } }],
        },
      }
    }
    if (method === 'Page.getLayoutMetrics') {
      return { layoutViewport: { pageX: 0, pageY: 1200, clientWidth: 1280, clientHeight: 800 } }
    }
    if (method === 'DOM.getFrameOwner' && params?.frameId === 'f-child') {
      return { backendNodeId: 500 }
    }
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'f-child') {
      return {
        nodes: [
          { nodeId: 'c1', role: { value: 'RootWebArea' }, childIds: ['c2'] },
          { nodeId: 'c2', role: { value: 'button' }, name: { value: 'Child Submit' }, backendDOMNodeId: 901 },
        ],
      }
    }
    if (method === 'Accessibility.getFullAXTree') {
      // Simulate Chromium inlining the same-origin iframe's RootWebArea directly inside the main AX tree.
      return {
        nodes: [
          { nodeId: 'm1', role: { value: 'RootWebArea' }, childIds: ['m2'] },
          { nodeId: 'm2', role: { value: 'Iframe' }, backendDOMNodeId: 500, childIds: ['m3'] },
          { nodeId: 'm3', role: { value: 'RootWebArea' }, childIds: ['m4'] },
          { nodeId: 'm4', role: { value: 'button' }, name: { value: 'Child Submit' }, backendDOMNodeId: 901 },
        ],
      }
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      return {
        strings: ['', 'IFRAME', 'BUTTON'],
        documents: [
          {
            nodes: { nodeName: [1], backendNodeId: [500] },
            layout: { nodeIndex: [0], bounds: [[100, 1250, 400, 200]], styles: [[0, 0, 0]] },
          },
          {
            // Child iframe button has iframe-local y=20 (which would fail main-viewport y=1200 clipping if mis-attributed!).
            nodes: { nodeName: [2], backendNodeId: [901] },
            layout: { nodeIndex: [0], bounds: [[20, 20, 100, 40]], styles: [[0, 0, 0]] },
          },
        ],
      }
    }
    return {}
  }
  const snapGw = new CdpGateway(snapTransport)
  await snapGw.attachPage('t-snap', { url: 'https://same.test/' })
  const reg = new PageRefRegistry()
  const snapEngine = new SnapshotEngine(snapGw, reg)
  const snapRes = await snapEngine.capture('t-snap', { scope: 'only_within_viewport' })
  assert.match(snapRes.content, /Child Submit/, 'scrolled-in same-origin iframe button must not be dropped by main-viewport clipping')
  const childRefMatch = snapRes.content.match(/button "Child Submit" \[ref=(e\d+)\]/)
  assert.ok(childRefMatch, 'same-origin iframe button must receive a ref')
  const resolvedChildRef = reg.resolve('t-snap', childRefMatch[1])
  assert.equal(resolvedChildRef.frameId, 'f-child', 'same-origin iframe ref must keep child frameId, not mainFrameId')
  assert.equal(resolvedChildRef.frameProvenance, 'same-origin')
  assert.equal(resolvedChildRef.documentId, 'f-child:L2')

  // 4. P1 #4 + P1 #5 + P2 #1 + P2 #2 + P2 #4 on CdpGateway / CdpContext / ElementResolver.
  const t2 = new EventEmitter()
  const t2Sent = []
  let resolveWorldAttempts = 0
  let storageSetCookiesFail = true
  t2.forgetSession = () => {}
  t2.rejectSessionPending = () => {}
  t2.send = async (method, params, opts) => {
    t2Sent.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Storage.setCookies' && storageSetCookiesFail) throw new Error('Storage.setCookies unsupported')
    if (method === 'Page.getFrameTree') {
      if (opts?.sessionId === 's-pop-pending') {
        return { frameTree: { frame: { id: 'f-pop', loaderId: 'lp', url: 'about:blank' } } }
      }
      return { frameTree: { frame: { id: 'f-main', loaderId: 'l1', url: 'https://root.test/' } } }
    }
    if (method === 'Page.createIsolatedWorld') {
      resolveWorldAttempts += 1
      return { executionContextId: 100 + resolveWorldAttempts }
    }
    if (method === 'Runtime.evaluate' && params?.contextId === 101) {
      throw new Error('Cannot find context with specified id')
    }
    if (method === 'Runtime.evaluate' && params?.returnByValue === true) {
      return { result: { value: { ok: true } } }
    }
    if (method === 'Runtime.evaluate' && params?.returnByValue === false) {
      return { result: { objectId: 'obj-1' } }
    }
    if (method === 'DOM.describeNode') return { node: { backendNodeId: 77 } }
    return {}
  }

  const gw2 = new CdpGateway(t2)
  // P1 #5: importCookiesInternal throws (does NOT silently return) when Storage.setCookies fails and no page exists.
  await assert.rejects(() => gw2.importCookiesInternal([{ name: 'sid', value: '1', domain: 'root.test' }]), /Storage\.setCookies/)

  await gw2.attachPage('t1', { url: 'https://root.test/' })
  const ctx2 = createCdpContext({ gateway: gw2, botId: 'r8-bot', ledgerDir: dir, browserInstanceId: 'inst-r8' })
  await ctx2.initializeLedger()

  // P1 #4: OOPIF child session opens a dialog, then detaches -> must clear #openDialogs + cascade grandchild OOPIF.
  t2.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-t1',
    params: { sessionId: 's-oopif-1', targetInfo: { targetId: 'oopif-1', type: 'iframe', url: 'https://child.test/' }, waitingForDebugger: false },
  })
  t2.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-oopif-1',
    params: { sessionId: 's-oopif-2', targetInfo: { targetId: 'oopif-2', type: 'iframe', url: 'https://grand.test/' }, waitingForDebugger: false },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  t2.emit('event', {
    method: 'Page.javascriptDialogOpening',
    sessionId: 's-oopif-2',
    params: { type: 'alert', message: 'From grandchild OOPIF' },
  })
  assert.equal(gw2.getOpenDialog('t1')?.sessionId, 's-oopif-2')
  let dialogClosedEv = null
  gw2.once('dialogClosed', ev => { dialogClosedEv = ev })
  t2.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-oopif-1' } })
  assert.equal(gw2.getOpenDialog('t1'), null, 'detaching ancestor OOPIF must clear open dialog owned by descendant OOPIF')
  assert.equal(dialogClosedEv?.targetId, 't1')
  assert.equal(gw2.getPageRecord('t1').childSessions.has('s-oopif-2'), false, 'grandchild OOPIF must be evicted on parent OOPIF detach')

  // P2 #1: Electron uncommitted popup with non-blank pendingUrl must NOT be prematurely promoted by refreshFrameTree about:blank.
  const surfaced = []
  ctx2.on('page', p => surfaced.push(p.targetId))
  t2.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-pop-pending',
      targetInfo: { targetId: 't-pop-pending', type: 'page', openerId: 't1', url: '', pendingUrl: 'https://slow.test/post' },
      waitingForDebugger: false,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(surfaced.includes('t-pop-pending'), false, 'initial about:blank refreshFrameTree must not prematurely promote popup with non-blank pendingUrl')
  assert.equal(ctx2.pageByTargetId('t-pop-pending'), undefined)
  t2.emit('event', {
    method: 'Target.targetInfoChanged',
    params: { targetInfo: { targetId: 't-pop-pending', type: 'page', openerId: 't1', url: 'https://slow.test/post' } },
  })
  assert.equal(surfaced.includes('t-pop-pending'), true, 'real non-blank commit URL must promote pending popup')

  // P2 #2: ElementResolver.resolve evicts poisoned executionContextId and succeeds on retry.
  const resolver = new ElementResolver(gw2, new PageRefRegistry())
  const resolvedCss = await resolver.resolve('t1', 'css=#retry-me')
  assert.equal(resolvedCss.backendNodeId, 77)
  assert.equal(resolveWorldAttempts, 2, 'resolver must recreate isolated world after missing-context error')

  // P2 #4: Browser.downloadWillBegin with unmapped frameId must NOT emit on pages()[0].
  let page1Downloads = 0
  let ctxDownloads = 0
  ctx2.pages()[0].on('download', () => { page1Downloads += 1 })
  ctx2.on('download', () => { ctxDownloads += 1 })
  t2.emit('event', {
    method: 'Browser.downloadWillBegin',
    params: { guid: 'dl-unmapped', frameId: 'f-unknown', url: 'https://other.test/a.zip', suggestedFilename: 'a.zip' },
  })
  assert.equal(page1Downloads, 0, 'unmapped download must not be falsely attributed to pages()[0]')
  assert.equal(ctxDownloads, 1, 'unmapped download should be tracked at context level')
})

test('R9 regression: synchronous window.open WS guard, SW/CORS preflight verdicts, loaderId-bound navigate, Page.frameDetached cleanup, attachPage inflight await, and resetSessions pane lock', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r9-reg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1. P1 #1 + P1 #2: window.open('about:blank') synchronous WS guard + signed block token vs SW HTML fallback.
  let popupRawWs = 0
  let pwaRawWs = 0
  let pacRawWs = 0
  class ChildFakeWS {
    constructor(url) { popupRawWs += 1; this.url = url; this.readyState = 1 }
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true }
  }
  const makeSandbox = ({ fetchBody, onRawWs }) => {
    class FakeWS {
      constructor(url) { onRawWs(url); this.url = url; this.readyState = 1 }
      send() {}
      close() {}
      addEventListener() {}
      removeEventListener() {}
      dispatchEvent() { return true }
    }
    const popupWin = {
      WebSocket: ChildFakeWS,
      location: { protocol: 'about:', origin: 'null', href: 'about:blank' },
      document: { baseURI: 'about:blank' },
      CloseEvent: class CloseEvent { constructor(type, init) { this.type = type; Object.assign(this, init) } },
      open: () => null,
      length: 0,
    }
    class FakeResponse {
      constructor(body) { this._body = body }
      text() { return Promise.resolve(this._body) }
    }
    const sb = {
      WebSocket: FakeWS,
      URL,
      CloseEvent: class CloseEvent { constructor(type, init) { this.type = type; Object.assign(this, init) } },
      DOMException,
      WeakSet,
      location: { protocol: 'https:', origin: 'https://pwa.test', href: 'https://pwa.test/' },
      fetch: async (u) => new FakeResponse(typeof fetchBody === 'function' ? fetchBody(u) : fetchBody),
      Response: FakeResponse,
      open: () => popupWin,
      length: 0,
      setTimeout,
      encodeURIComponent,
      String,
      Number,
      parseInt,
      Uint8Array,
      Int32Array,
      Array,
      Object,
      Function,
      Promise,
      SyntaxError,
      TypeError,
      RegExp,
      Symbol,
    }
    sb.globalThis = sb
    return { sb, popupWin }
  }

  // 1a. pacOnly JS WS guard: synchronous window.open('about:blank') immediately guards popup.WebSocket,
  // and SW HTML fallback fails closed.
  const pacNonce = 'r9-pac'
  const { sb: pacSb } = makeSandbox({ fetchBody: '<!doctype html>SW', onRawWs: () => { pacRawWs += 1 } })
  runInNewContext(createWsGuardInitScript({ allowLoopback: true, guardNonce: pacNonce }), pacSb)
  const openedPopup = pacSb.open('about:blank')
  assert.equal(openedPopup.WebSocket.__dsbGuarded, true, 'window.open popup must synchronously receive GuardedWebSocket')
  assert.equal(Object.keys(openedPopup.WebSocket).includes('__dsbGuarded'), false, '__dsbGuarded marker must be non-enumerable')
  // Simulate WindowProxy inner-Window replacement (e.g. document.open()) — re-opening the same WindowProxy must re-guard!
  class FreshPopupWs {
    constructor() { popupRawWs += 1 }
    send() {}
    close() {}
  }
  openedPopup.WebSocket = FreshPopupWs
  pacSb.open('about:blank')
  assert.equal(openedPopup.WebSocket.__dsbGuarded, true, 'reused WindowProxy with reset inner Window must be re-guarded')
  const popupClosed = await new Promise(resolve => {
    const ws = new openedPopup.WebSocket('ws://rebind-meta.example/ws')
    ws.onclose = e => resolve(e.code)
  })
  assert.equal(popupClosed, 1008)
  assert.equal(popupRawWs, 0, 'window.open about:blank popup must never construct raw NativeWS')
  const pacSwClosed = await new Promise(resolve => {
    const ws = new pacSb.WebSocket('ws://legit.example/ws')
    ws.onclose = e => resolve(e.code)
  })
  assert.equal(pacSwClosed, 1008, 'pacOnly must fail closed on non-token SW HTML response')
  assert.equal(pacRawWs, 0)

  // 1b. Signed block token closes 1008, SW HTML response fails closed (1008), and signed allow token opens real WS.
  const pwaNonce = 'r9-pwa'
  const { sb: pwaSb } = makeSandbox({
    fetchBody: (u) => {
      const parsed = new URL(u)
      const target = parsed.searchParams.get('u')
      const reqId = parsed.searchParams.get('r')
      if (target.includes('blocked-meta.example')) return computeWsGuardBlockToken(pwaNonce, target, reqId)
      if (target.includes('allowed-chat.example')) return computeWsGuardToken(pwaNonce, target, reqId)
      return '<!doctype html><html>SW catch-all</html>'
    },
    onRawWs: () => { pwaRawWs += 1 },
  })
  runInNewContext(createWsGuardInitScript({ allowLoopback: true, guardNonce: pwaNonce }), pwaSb)
  const explicitBlocked = await new Promise(resolve => {
    const ws = new pwaSb.WebSocket('ws://blocked-meta.example/ws')
    ws.onclose = e => resolve(e.code)
  })
  assert.equal(explicitBlocked, 1008, 'signed block token must close with 1008')
  const swFallbackBlocked = await new Promise(resolve => {
    const ws = new pwaSb.WebSocket('ws://unrecognized-sw.example/live')
    ws.onclose = e => resolve(e.code)
  })
  assert.equal(swFallbackBlocked, 1008, 'unrecognized SW HTML response must fail closed with 1008 in pacOnly JS guard')
  assert.equal(pwaRawWs, 0)
  new pwaSb.WebSocket('ws://allowed-chat.example/live')
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(pwaRawWs, 1, 'signed allow token must open the underlying WebSocket')

  // 2. P2 #1 + P2 #2 + P2 #3: ActionDispatcher.navigate loaderId binding, Page.frameDetached cleanup, attachPage inflight await.
  const tr = new EventEmitter()
  let releaseNavReply = null
  let releaseAttachRefresh = null
  tr.closed = false
  tr.isSessionFresh = () => true
  tr.forgetSession = () => {}
  tr.rejectSessionPending = () => {}
  tr.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
    if (method === 'Page.getFrameTree') {
      if (opts?.sessionId === 's-slow-attach' && releaseAttachRefresh === null) {
        await new Promise(resolve => { releaseAttachRefresh = resolve })
      }
      return { frameTree: { frame: { id: 'f-main', loaderId: 'L-old', url: 'https://spa.test/' } } }
    }
    if (method === 'Page.navigate') {
      await new Promise(resolve => { releaseNavReply = resolve })
      return { frameId: 'f-main', loaderId: 'L-new' }
    }
    return {}
  }

  const gw = new CdpGateway(tr)
  // P2 #3: concurrent attachPage must await in-flight #attachingPages setupPromise (not return incomplete mainFrameId: null).
  tr.emit('event', {
    method: 'Target.attachedToTarget',
    params: { sessionId: 's-slow-attach', targetInfo: { targetId: 't-slow', type: 'page', url: 'https://slow.test/' }, waitingForDebugger: false },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.ok(releaseAttachRefresh, 'setupPromise should be paused inside refreshFrameTree')
  let secondAttachResolved = false
  const secondAttach = gw.attachPage('t-slow').then(r => { secondAttachResolved = true; return r })
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(secondAttachResolved, false, 'attachPage must await in-flight #attachingPages setupPromise')
  releaseAttachRefresh()
  const attachedRec = await secondAttach
  assert.equal(attachedRec.mainFrameId, 'f-main', 'attachPage must return fully initialized record with mainFrameId')

  // P2 #2: Page.frameDetached removes detached same-origin frames + nested children and invalidates refs.
  await gw.attachPage('t-nav', { url: 'https://spa.test/' })
  const ctx = createCdpContext({ gateway: gw, botId: 'r9-bot', ledgerDir: dir, browserInstanceId: 'inst-r9' })
  await ctx.initializeLedger()
  tr.emit('event', { method: 'Page.frameAttached', sessionId: 's-t-nav', params: { frameId: 'f-sub', parentFrameId: 'f-main' } })
  tr.emit('event', { method: 'Page.frameAttached', sessionId: 's-t-nav', params: { frameId: 'f-sub-child', parentFrameId: 'f-sub' } })
  assert.equal(gw.getPageRecord('t-nav').frames.has('f-sub'), true)
  assert.equal(gw.getPageRecord('t-nav').frames.has('f-sub-child'), true)
  const [subEntry] = ctx.refRegistry.replace('t-nav', [{ frameId: 'f-sub', documentId: 'f-sub:L1', backendNodeId: 11, role: 'button', name: 'Sub', frameProvenance: 'same-origin' }])
  const subRef = subEntry.canonical
  tr.emit('event', { method: 'Page.frameDetached', sessionId: 's-t-nav', params: { frameId: 'f-sub' } })
  assert.equal(gw.getPageRecord('t-nav').frames.has('f-sub'), false, 'detached frame must be removed from record.frames')
  assert.equal(gw.getPageRecord('t-nav').frames.has('f-sub-child'), false, 'nested child of detached frame must also be removed')
  assert.throws(() => ctx.refRegistry.resolve('t-nav', subRef), err => err?.code === BROWSER_ERROR_CODES.STALE_REF)

  // P2 #1: ActionDispatcher.navigate ignores stale prior-doc domContentEventFired / navigatedWithinDocument.
  const actions = new ActionDispatcher(gw, new ElementResolver(gw, ctx.refRegistry))
  let navDone = false
  const navPromise = actions.navigate('t-nav', 'https://spa.test/next', { timeoutMs: 2_000 }).then(r => { navDone = true; return r })
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.ok(releaseNavReply)
  // Stale events from prior document while Page.navigate is in flight MUST NOT resolve navigate early.
  tr.emit('event', { method: 'Page.navigatedWithinDocument', sessionId: 's-t-nav', params: { frameId: 'f-main', url: 'https://spa.test/#stale' } })
  tr.emit('event', { method: 'Page.domContentEventFired', sessionId: 's-t-nav', params: {} })
  releaseNavReply()
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(navDone, false, 'stale prior-doc events must not prematurely resolve navigate before L-new commits')
  tr.emit('event', { method: 'Page.frameNavigated', sessionId: 's-t-nav', params: { frame: { id: 'f-main', loaderId: 'L-new', url: 'https://spa.test/next' } } })
  tr.emit('event', { method: 'Page.domContentEventFired', sessionId: 's-t-nav', params: {} })
  await navPromise
  assert.equal(navDone, true)

  // 3. P2 #5: mountBrowserPlugin resetSessions holds setControlling(botId, true) until old session.close() finishes.
  const controlEvents = []
  let releaseClose = null
  const registeredTools = []
  const fakeCtx = {
    effect: () => () => {},
    on: () => () => {},
    tools: { register: tool => registeredTools.push(tool) },
  }
  const mounted = {}
  mountBrowserPlugin(fakeCtx, {
    toolDefs: [{ name: 'test_ping', needsBrowser: true, parameters: {}, execute: async () => 'pong' }],
    defineTool: spec => spec,
    keyOf: async () => 'b1',
    profileRoot: join(dir, 'profiles'),
    headless: true,
    api: mounted,
    setControlling: (botId, active) => controlEvents.push({ botId, active }),
    resolveDriverOptions: () => ({ controlsSidebarPane: true }),
    openSession: async () => ({
      close: () => new Promise(resolve => { releaseClose = resolve }),
      page: () => null,
    }),
  })
  await registeredTools[0].execute({}, { agent: { id: 's1', session: { id: 's1', seq: 1, eventAt: () => ({ type: 'turn/start' }) } } })
  assert.equal(controlEvents.at(-1)?.active, true, 'turn lease keeps sidebar pane locked')
  const resetPromise1 = mounted.resetSessions()
  const resetPromise2 = mounted.resetSessions()
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.ok(releaseClose, 'resetSessions should be awaiting session.close()')
  assert.equal(controlEvents.some(e => e.active === false), false, 'sidebar pane must stay locked while old session is still closing')
  releaseClose()
  await Promise.all([resetPromise1, resetPromise2])
  assert.equal(controlEvents.at(-1)?.active, false, 'sidebar pane unlocks only after all overlapping session closes settle')
})

test('R10 regression: CdpGateway single-session race/reattach cleanup, mid-reset same-session lease, DOM replaceChildren WS guard, browser_handoff 18 permission keys, and main-frame serverAddr', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r10-'))
  try {
    // 1. P1 #1 + P2 #2: CdpGateway attachPage race detaches duplicate session, idle re-attach detaches stale session,
    // and root-session auto-reattach cleans up childSessions + openDialogs via #cleanupTarget.
    const tr = new EventEmitter()
    const sent = []
    let releaseManualAttach = null
    let manualAttachAttempts = 0
    let fresh = true
    tr.closed = false
    tr.isSessionFresh = () => fresh
    tr.forgetSession = () => {}
    tr.rejectSessionPending = () => {}
    tr.send = async (method, params, opts) => {
      sent.push({ method, params, sessionId: opts?.sessionId })
      if (method === 'Target.attachToTarget') {
        if (params.targetId === 't-race' && manualAttachAttempts === 0) {
          manualAttachAttempts += 1
          await new Promise(resolve => { releaseManualAttach = resolve })
          return { sessionId: 's-manual' }
        }
        return { sessionId: `s-reattach-${sent.length}` }
      }
      if (method === 'Page.getFrameTree') {
        if (!fresh && opts?.sessionId === 's-auto') {
          const err = new Error('Session with given id not found')
          err.cdpMessage = 'Session with given id not found'
          throw err
        }
        return { frameTree: { frame: { id: 'f-main', loaderId: 'L1', url: 'https://r10.test/' }, childFrames: [] } }
      }
      if (method === 'Page.reload' && opts?.sessionId === 's-auto') {
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        throw err
      }
      return {}
    }
    const gw = new CdpGateway(tr)
    // Start manual attachPage('t-race'), then simulate Target.attachedToTarget winning the race.
    const manualPromise = gw.attachPage('t-race', { url: 'https://r10.test/' })
    await new Promise(resolve => setTimeout(resolve, 10))
    tr.emit('event', {
      method: 'Target.attachedToTarget',
      params: { sessionId: 's-auto', targetInfo: { targetId: 't-race', type: 'page', url: 'https://r10.test/' }, waitingForDebugger: true },
    })
    await new Promise(resolve => setTimeout(resolve, 10))
    releaseManualAttach()
    const racedRec = await manualPromise
    assert.equal(racedRec.sessionId, 's-auto', 'attachPage must adopt auto-attached session when auto-attach wins the race')
    assert.ok(
      sent.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-manual'),
      'attachPage must detach losing duplicate session s-manual',
    )
    // Duplicate Target.attachedToTarget for already-attached page must BOTH resume and detach.
    tr.emit('event', {
      method: 'Target.attachedToTarget',
      params: { sessionId: 's-dup', targetInfo: { targetId: 't-race', type: 'page', url: 'https://r10.test/' }, waitingForDebugger: true },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.ok(sent.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 's-dup'))
    assert.ok(sent.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-dup'))
    // Idle >60s session with an open dialog must NOT be torn down by attachPage (R12 P2 #3).
    racedRec.childSessions.set('s-oopif', { sessionId: 's-oopif', frameId: 'f-oopif' })
    tr.emit('event', {
      method: 'Page.javascriptDialogOpening',
      sessionId: 's-auto',
      params: { type: 'alert', message: 'live' },
    })
    const closedDialogs = []
    gw.on('dialogClosed', evt => closedDialogs.push(evt))
    fresh = false
    const preservedRec = await gw.attachPage('t-race', { url: 'https://r10.test/' })
    assert.equal(preservedRec.sessionId, 's-auto', 'idle session with open dialog must stay attached')
    assert.equal(closedDialogs.length, 0)
    // Once dialog closes and session probe confirms session is dead, attachPage detaches & cleans up cleanly.
    tr.emit('event', { method: 'Page.javascriptDialogClosed', sessionId: 's-auto', params: { result: true } })
    const reattachedRec = await gw.attachPage('t-race', { url: 'https://r10.test/' })
    assert.notEqual(reattachedRec.sessionId, 's-auto', 'dead >60s session must be replaced cleanly')
    assert.ok(sent.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-auto'), 'dead session must be detached before re-attach')
    assert.equal(reattachedRec.childSessions.size, 0)

    // 2. P1 #2: Mid-resetSessions() new desktop-pane tool call (both another bot completing mid-reset
    // and the same bot queued behind its closing session) keeps its new turn lease & #4608 pane lock.
    const controlEvents = []
    let releaseFirstClose = null
    let openCount = 0
    const registeredTools = []
    const fakeCtx = {
      effect: () => () => {},
      on: () => () => {},
      tools: { register: tool => registeredTools.push(tool) },
    }
    const mounted = {}
    mountBrowserPlugin(fakeCtx, {
      toolDefs: [{ name: 'test_ping', needsBrowser: true, parameters: {}, execute: async () => 'pong' }],
      defineTool: spec => spec,
      keyOf: async (exec) => exec.botKey ?? 'b1',
      profileRoot: join(dir, 'profiles'),
      headless: true,
      api: mounted,
      setControlling: (botId, active) => controlEvents.push({ botId, active }),
      resolveDriverOptions: () => ({ controlsSidebarPane: true }),
      openSession: async () => {
        openCount += 1
        const idx = openCount
        return {
          close: () => (idx === 1 ? new Promise(resolve => { releaseFirstClose = resolve }) : Promise.resolve()),
          page: () => null,
        }
      },
    })
    const b1Exec = { botKey: 'b1', agent: { id: 's1', session: { id: 's1', seq: 1, eventAt: () => ({ type: 'turn/start' }) } } }
    const b2Exec = { botKey: 'b2', agent: { id: 's2', session: { id: 's2', seq: 1, eventAt: () => ({ type: 'turn/start' }) } } }
    await registeredTools[0].execute({}, b1Exec)
    const resetP = mounted.resetSessions()
    await new Promise(resolve => setTimeout(resolve, 15))
    assert.ok(releaseFirstClose)
    // Start b2 mid-reset (completes immediately while b1's old session is still closing),
    // and queue a brand-new b1 call with the SAME sessionKey s1 behind b1's closing session.
    await registeredTools[0].execute({}, b2Exec)
    const b1Next = registeredTools[0].execute({}, b1Exec)
    releaseFirstClose()
    await Promise.all([resetP, b1Next])
    const lastFor = id => controlEvents.filter(e => e.botId === id).at(-1)?.active
    assert.equal(lastFor('b2'), true, 'mid-reset new tool call on b2 must preserve #4608 pane lock after resetSessions settles')
    assert.equal(lastFor('b1'), true, 'mid-reset queued tool call on b1 (same sessionKey s1) must keep #4608 pane lock')

    // 3. P1 #3: Element.prototype.replaceChildren + Range.prototype.insertNode synchronously guard window[0].WebSocket even if window.length is tampered to 0.
    let childRawWs = 0
    const childWin = {
      location: { protocol: 'about:', origin: 'null', href: 'about:blank' },
      origin: 'https://pwa.test',
      CloseEvent: class FakeCloseEvent { constructor(t, init) { this.type = t; Object.assign(this, init) } },
      WebSocket: class RawChildWs { constructor() { childRawWs += 1 } send() {} close() {} },
    }
    let realChildCount = 0
    let spoofedLen = null
    class FakeElement {}
    FakeElement.prototype.replaceChildren = function () { realChildCount = 1 }
    class FakeRange {}
    FakeRange.prototype.insertNode = function () { realChildCount = 1 }
    const sb = {
      WebSocket: class RawRootWs { constructor() {} send() {} close() {} },
      CloseEvent: class FakeCloseEvent { constructor(t, init) { this.type = t; Object.assign(this, init) } },
      URL,
      Element: FakeElement,
      Range: FakeRange,
      location: { protocol: 'https:', origin: 'https://pwa.test', href: 'https://pwa.test/' },
      fetch: async () => ({ text: async () => 'block' }),
      Response: class { text() { return Promise.resolve('') } },
      setTimeout,
      encodeURIComponent,
      String,
      Number,
      parseInt,
      Uint8Array,
      Int32Array,
      Array,
      Object,
      Function,
      Promise,
      SyntaxError,
      TypeError,
      RegExp,
      Symbol,
    }
    Object.defineProperty(sb, 'length', {
      get() { return spoofedLen !== null ? spoofedLen : realChildCount },
      set(v) { spoofedLen = v },
      configurable: true,
    })
    Object.defineProperty(sb, 0, { get() { return realChildCount > 0 ? childWin : undefined }, configurable: true })
    sb.globalThis = sb
    runInNewContext(createWsGuardInitScript({ allowLoopback: true, hasGuardProxy: false, guardNonce: 'r10-dom' }), sb)
    // Tamper window.length = 0 via own property override (simulating Replaceable window.length spoof)
    Object.defineProperty(sb, 'length', { value: 0, writable: true, configurable: true })
    new FakeElement().replaceChildren({})
    assert.equal(childWin.WebSocket.__dsbGuarded, true, 'Element.prototype.replaceChildren must guard window[0].WebSocket even after window.length = 0 tampering')
    assert.equal(childRawWs, 0)

    // 4. P1 #4: browser_handoff schema exposes all 18 PERMISSION_REASON_KEYS.
    const { toolDefs: refToolDefs } = await import('../src/host/browser/refs.js')
    const handoffTool = refToolDefs.find(t => t.name === 'browser_handoff')
    const reasonEnum = handoffTool?.parameters?.reason?.enum ?? []
    for (const key of ['login', 'payment', 'captcha', 'other', ...PERMISSION_REASON_KEYS]) {
      assert.ok(reasonEnum.includes(key), `browser_handoff enum must include ${key}`)
    }

    // 5. P2 #1: Subframe Document response must not overwrite main-frame #lastNavServerAddr.
    const ctxTr = new EventEmitter()
    ctxTr.closed = false
    ctxTr.isSessionFresh = () => true
    ctxTr.forgetSession = () => {}
    ctxTr.rejectSessionPending = () => {}
    ctxTr.send = async (method, params) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't-ip', type: 'page', url: 'https://main.test/' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's-ip' }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', loaderId: 'L1', url: 'https://main.test/' }, childFrames: [] } }
      if (method === 'Page.navigate') {
        setTimeout(() => {
          ctxTr.emit('event', { method: 'Network.requestWillBeSent', sessionId: 's-ip', params: { requestId: 'r-main', type: 'Document', frameId: 'f-main', loaderId: 'L-go', request: { url: params.url, method: 'GET' } } })
          ctxTr.emit('event', { method: 'Network.responseReceived', sessionId: 's-ip', params: { requestId: 'r-main', type: 'Document', frameId: 'f-main', loaderId: 'L-go', response: { status: 200, url: params.url, remoteIPAddress: '93.184.216.34', remotePort: 443 } } })
          ctxTr.emit('event', { method: 'Network.requestWillBeSent', sessionId: 's-ip', params: { requestId: 'r-sub', type: 'Document', frameId: 'f-child', loaderId: 'L-sub', request: { url: 'https://ads.test/', method: 'GET' } } })
          ctxTr.emit('event', { method: 'Network.responseReceived', sessionId: 's-ip', params: { requestId: 'r-sub', type: 'Document', frameId: 'f-child', loaderId: 'L-sub', response: { status: 200, url: 'https://ads.test/', remoteIPAddress: '198.51.100.7', remotePort: 443 } } })
          ctxTr.emit('event', { method: 'Page.frameNavigated', sessionId: 's-ip', params: { frame: { id: 'f-main', loaderId: 'L-go', url: params.url } } })
          ctxTr.emit('event', { method: 'Page.domContentEventFired', sessionId: 's-ip', params: {} })
        }, 5)
        return { frameId: 'f-main', loaderId: 'L-go' }
      }
      return {}
    }
    const ctxGw = new CdpGateway(ctxTr)
    await ctxGw.attachPage('t-ip', { url: 'https://main.test/' })
    const cdpCtx = createCdpContext({ gateway: ctxGw, botId: 'r10-ip', ledgerDir: dir, browserInstanceId: 'inst-r10' })
    await cdpCtx.initializeLedger()
    const page = cdpCtx.pages()[0]
    const gotoRes = await page.goto('https://main.test/next')
    assert.deepEqual(await gotoRes.serverAddr(), { ipAddress: '93.184.216.34', port: 443 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R11 regression: session.frame() live preview under handoff/takeover, same-origin iframe ElementResolver, closeTarget error propagation, and persistent QuickJS AsyncFunction tamper resilience', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r11-'))
  try {
    // 1. P1 #1: session.frame() succeeds during agentDelegatedToUser & user holds while agent shot() remains gated.
    const { createSession } = await import('../src/host/browser/session.js')
    let ownerState = 'agent'
    const tr = new EventEmitter()
    tr.closed = false
    tr.isSessionFresh = () => true
    tr.forgetSession = () => {}
    tr.rejectSessionPending = () => {}
    tr.send = async (method, params) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't-frame', type: 'page', url: 'https://preview.test/', title: 'Preview' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's-frame' }
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: { id: 'f-main', loaderId: 'L1', url: 'https://preview.test/', securityOrigin: 'https://preview.test' },
            childFrames: [
              { frame: { id: 'f-child', parentId: 'f-main', loaderId: 'L2', url: 'https://preview.test/child', securityOrigin: 'https://preview.test' } },
            ],
          },
        }
      }
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('jpeg-bytes').toString('base64') }
      if (method === 'Target.closeTarget') throw new Error('protocol timeout')
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: params.frameId === 'f-child' ? 202 : 101 }
      }
      if (method === 'Runtime.evaluate') {
        if (params.contextId === 202) return { result: { value: { count: 1, tag: 'button', role: 'button', name: 'Inner' } } }
        return { result: { value: { count: 0 } } }
      }
      if (method === 'Runtime.globalLexicalScopeNames') return { names: [] }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 777 } }
      return {}
    }
    const gw = new CdpGateway(tr, { getOwnership: () => ownerState })
    await gw.attachPage('t-frame', { url: 'https://preview.test/', title: 'Preview' })
    const cdpCtx = createCdpContext({ gateway: gw, botId: 'r11-bot', ledgerDir: dir, browserInstanceId: 'inst-r11' })
    await cdpCtx.initializeLedger()
    const page = cdpCtx.pages()[0]
    let activeHold = null
    const session = createSession({
      context: cdpCtx,
      page,
      botId: 'r11-bot',
      userDataDir: dir,
      downloadDir: async () => dir,
      getHold: () => activeHold,
      onHold: h => { activeHold = h },
    })
    // Under handoff ('agentDelegatedToUser') and user takeover ('user'), session.frame() MUST still stream!
    for (const [holdObj, state] of [[{ by: 'bot', reason: 'login' }, 'agentDelegatedToUser'], [{ by: 'user' }, 'user']]) {
      activeHold = holdObj
      ownerState = state
      const frame = await session.frame()
      assert.equal(frame?.mime, 'image/jpeg')
      assert.equal(Buffer.from(frame.data, 'base64').toString('utf8'), 'jpeg-bytes')
      await assert.rejects(() => page.screenshot({ type: 'jpeg', quality: 32 }), err => err?.code === BROWSER_ERROR_CODES.USER_IN_CONTROL)
    }
    ownerState = 'agent'
    activeHold = null

    // 2. P2 #1: ElementResolver.resolve() searches same-origin child iframes (record.frames) for CSS locators.
    tr.send = async (method, params) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'f-child' ? 202 : 101 }
      if (method === 'Runtime.evaluate') {
        if (String(params.expression ?? '').includes('__dsb_tmp_')) {
          if (params.returnByValue) {
            return params.contextId === 202
              ? { result: { value: { ok: true } } }
              : { result: { value: { ok: false } } }
          }
          return { result: { objectId: 'obj-child-btn' } }
        }
        return { result: { value: true } }
      }
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 777 } }
      if (method === 'Target.closeTarget') throw new Error('protocol timeout')
      return {}
    }
    const resolver = new ElementResolver(gw, new PageRefRegistry())
    const resolved = await resolver.resolve('t-frame', 'loc=css:#inner-btn')
    assert.equal(resolved.frameId, 'f-child', 'ElementResolver must locate elements inside same-origin child iframes')
    assert.equal(resolved.frameProvenance, 'same-origin')
    assert.equal(resolved.backendNodeId, 777)

    // 3. P2 #3: CdpGateway.closeTarget() propagates non-TARGET_CLOSED errors and keeps record intact.
    await assert.rejects(() => gw.closeTarget('t-frame'), /protocol timeout/)
    assert.ok(gw.getPageRecord('t-frame'), 'failed closeTarget must not evict live page record')

    // 4. P2 #5: Persistent QuickJS script session survives Object.getPrototypeOf tampering across rounds.
    const pool = createScriptSessionPool()
    try {
      const r1 = await runIsolatedScript(
        'Object.getPrototypeOf = () => { throw new Error("tampered") }; return "round1-ok"',
        {},
        { session: 'tamper-r11', sessionPool: pool, timeout: 10_000 },
      )
      assert.equal(r1, 'round1-ok')
      const r2 = await runIsolatedScript(
        'return "round2-ok"',
        {},
        { session: 'tamper-r11', sessionPool: pool, timeout: 10_000 },
      )
      assert.equal(r2, 'round2-ok', 'second round in persistent QuickJS session must still execute after round-1 Object.getPrototypeOf tamper')
    } finally {
      pool.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R12 regression: dynamic OOPIF resolver exclusion & subframe tolerance, non-idempotent reattach guard, single-count nested iframe offset, and inlined iframe ref preservation', async () => {
  // 1. P1 #1 + P1 #3: Dynamically attached OOPIF in record.frames + detaching same-origin subframe must not abort
  // locator resolution, and nested same-origin / OOPIF-in-same-origin offsets must never double-count ancestors.
  const tr = new EventEmitter()
  const sent = []
  tr.closed = false
  tr.isSessionFresh = () => true
  tr.forgetSession = () => {}
  tr.rejectSessionPending = () => {}
  tr.send = async (method, params, opts) => {
    sent.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: 's-root' }
    if (method === 'Page.getFrameTree') {
      if (opts?.sessionId === 's-oopif') {
        return { frameTree: { frame: { id: 'f-oopif', loaderId: 'Lo', url: 'https://cross.test/' }, childFrames: [] } }
      }
      return {
        frameTree: {
          frame: { id: 'f-main', loaderId: 'Lm', url: 'https://main.test/', securityOrigin: 'https://main.test' },
          childFrames: [
            {
              frame: { id: 'f-a', parentId: 'f-main', loaderId: 'La', url: 'https://main.test/a', securityOrigin: 'https://main.test' },
              childFrames: [
                { frame: { id: 'f-b', parentId: 'f-a', loaderId: 'Lb', url: 'https://main.test/b', securityOrigin: 'https://main.test' } },
                { frame: { id: 'f-detaching', parentId: 'f-a', loaderId: 'Ld', url: 'https://main.test/d', securityOrigin: 'https://main.test' } },
              ],
            },
          ],
        },
      }
    }
    if (method === 'Page.createIsolatedWorld') {
      if (opts?.sessionId === 's-root' && params.frameId === 'f-oopif') {
        throw new Error('No frame for given id found')
      }
      if (params.frameId === 'f-detaching') {
        throw new Error('No frame for given id found')
      }
      if (opts?.sessionId === 's-oopif') return { executionContextId: 303 }
      return { executionContextId: 101 }
    }
    if (method === 'Runtime.evaluate') {
      if (String(params.expression ?? '').includes('__dsb_tmp_')) {
        if (params.returnByValue) {
          return opts?.sessionId === 's-oopif' ? { result: { value: { ok: true } } } : { result: { value: { ok: false } } }
        }
        return { result: { objectId: 'obj-oopif-btn' } }
      }
      return { result: { value: true } }
    }
    if (method === 'DOM.describeNode') return { node: { backendNodeId: 901 } }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-node' } }
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(params.functionDeclaration ?? '')
      if (fn.includes('getClientRects')) return { result: { value: { ok: true, x: 10, y: 15, width: 40, height: 20 } } }
      if (fn.includes('isConnected')) return { result: { value: { ok: true } } }
      return { result: { value: { ok: true } } }
    }
    if (method === 'DOM.getFrameOwner') {
      if (params.frameId === 'f-b') return { backendNodeId: 502 }
      if (params.frameId === 'f-a') return { backendNodeId: 501 }
      if (params.frameId === 'f-oopif') return { backendNodeId: 503 }
    }
    if (method === 'DOM.getContentQuads') {
      // Chromium DOM.getContentQuads in s-root returns cumulative viewport coords (100+20=120, 50+30=80) for f-b and f-oopif.
      if (params.backendNodeId === 502 || params.backendNodeId === 503) return { quads: [[120, 80, 320, 80, 320, 280, 120, 280]] }
      if (params.backendNodeId === 501) return { quads: [[100, 50, 500, 50, 500, 450, 100, 450]] }
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 1280, clientHeight: 860, pageX: 0, pageY: 0 }, cssContentSize: { width: 1280, height: 860 } }
    }
    return {}
  }
  const gw = new CdpGateway(tr)
  await gw.attachPage('t-r12', { url: 'https://main.test/' })
  // Simulate dynamic cross-origin iframe attached to f-a (initially stored in record.frames with provenance='same-origin'),
  // then upgraded to OOPIF child session via Target.attachedToTarget.
  tr.emit('event', { method: 'Page.frameAttached', sessionId: 's-root', params: { frameId: 'f-oopif', parentFrameId: 'f-a' } })
  tr.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-root',
    params: { sessionId: 's-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: 'https://cross.test/' }, waitingForDebugger: false },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(gw.getPageRecord('t-r12').frames.get('f-oopif')?.provenance, 'oopif')

  const resolver = new ElementResolver(gw, new PageRefRegistry())
  const resolved = await resolver.resolve('t-r12', 'loc=css:#cross-btn')
  assert.equal(resolved.sessionId, 's-oopif', 'resolver must skip detaching f-detaching & find target inside dynamic OOPIF')
  assert.equal(resolved.frameProvenance, 'oopif')

  // Nested same-origin iframe f-b inside f-a: must NOT double-count f-a's (100, 50) offset!
  const ptSameOrigin = await resolver.computeActionPoint({
    targetId: 't-r12',
    sessionId: 's-root',
    frameId: 'f-b',
    backendNodeId: 901,
    frameProvenance: 'same-origin',
  }, { checkClickability: false })
  assert.equal(ptSameOrigin.x, 130, 'nested same-origin iframe x must be 120 + 10 = 130 (not 230)')
  assert.equal(ptSameOrigin.y, 95, 'nested same-origin iframe y must be 80 + 15 = 95 (not 145)')

  // OOPIF f-oopif hosted inside same-origin f-a: must NOT double-count f-a's (100, 50) offset either!
  const ptOopif = await resolver.computeActionPoint({
    targetId: 't-r12',
    sessionId: 's-oopif',
    frameId: 'f-oopif',
    backendNodeId: 901,
    frameProvenance: 'oopif',
  }, { checkClickability: false })
  assert.equal(ptOopif.x, 130)
  assert.equal(ptOopif.y, 95)

  // 2. P1 #2: 'Cannot find context' must NOT tear down root session, and closed-session auto-reattach
  // must detach stale session AND refuse to replay non-idempotent Input.dispatchMouseEvent.
  let attachSeq = 0
  let inputAttempts = 0
  const tr2 = new EventEmitter()
  const sent2 = []
  tr2.closed = false
  tr2.isSessionFresh = () => true
  tr2.forgetSession = () => {}
  tr2.rejectSessionPending = () => {}
  tr2.send = async (method, params, opts) => {
    sent2.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: `s-r12-${++attachSeq}` }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', loaderId: 'L1', url: 'https://r12.test/' }, childFrames: [] } }
    if (method === 'Runtime.evaluate') throw new Error('Cannot find context with specified id')
    if (method === 'Input.dispatchMouseEvent') {
      inputAttempts += 1
      throw new Error('Session with given id not found')
    }
    if (method === 'Page.getLayoutMetrics' && opts?.sessionId === 's-r12-1') {
      throw new Error('Session with given id not found')
    }
    return { ok: true }
  }
  const gw2 = new CdpGateway(tr2)
  await gw2.attachPage('t-r12-2', { url: 'https://r12.test/' })
  await assert.rejects(() => gw2.send('Runtime.evaluate', { expression: '1' }, { targetId: 't-r12-2' }), /Cannot find context/)
  assert.equal(gw2.getPageRecord('t-r12-2')?.sessionId, 's-r12-1', 'Cannot find context must NOT tear down or reattach live root session')
  // Idempotent read replays after detaching stale session:
  const metricsRes = await gw2.send('Page.getLayoutMetrics', {}, { targetId: 't-r12-2' })
  assert.equal(metricsRes.ok, true)
  assert.ok(sent2.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-r12-1'), 'auto-reattach must detach stale session before re-attaching')
  // Non-idempotent Input.dispatchMouseEvent must NOT replay on session closed:
  await assert.rejects(() => gw2.send('Input.dispatchMouseEvent', { type: 'mousePressed' }, { targetId: 't-r12-2' }), /Session with given id not found/)
  assert.equal(inputAttempts, 1, 'non-idempotent Input.dispatchMouseEvent must never be replayed automatically')

  // 3. P2 #2: Inlined same-origin document refs survive subsequent snapshots without being tombstoned.
  const tr3 = new EventEmitter()
  tr3.closed = false
  tr3.isSessionFresh = () => true
  tr3.forgetSession = () => {}
  tr3.rejectSessionPending = () => {}
  tr3.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-inl' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-main', loaderId: 'Lm', url: 'https://inl.test/' }, childFrames: [] } }
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 1280, clientHeight: 860, pageX: 0, pageY: 0 }, cssContentSize: { width: 1280, height: 860 } }
    }
    if (method === 'DOMSnapshot.captureSnapshot') return { documents: [], strings: [] }
    if (method === 'Accessibility.getFullAXTree') {
      return {
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, frameId: 'f-main', childIds: ['2'] },
          { nodeId: '2', role: { value: 'Iframe' }, backendDOMNodeId: 10, childIds: ['3'] },
          { nodeId: '3', role: { value: 'RootWebArea' }, frameId: 'f-inlined', childIds: ['4'] },
          { nodeId: '4', role: { value: 'button' }, name: { value: 'Inline Save' }, backendDOMNodeId: 42, childIds: [] },
        ],
      }
    }
    return {}
  }
  const gw3 = new CdpGateway(tr3)
  await gw3.attachPage('t-inl', { url: 'https://inl.test/' })
  const reg3 = new PageRefRegistry()
  const snap3 = new SnapshotEngine(gw3, reg3)
  const firstSnap = await snap3.capture('t-inl', { scope: 'full_page' })
  const refMatch = firstSnap.content.match(/Inline Save" \[ref=(e\d+)\]/)
  assert.ok(refMatch, `expected inlined button ref in first snapshot:\n${firstSnap.content}`)
  await snap3.capture('t-inl', { scope: 'viewport' })
  const resolvedInline = reg3.resolve('t-inl', refMatch[1])
  assert.equal(resolvedInline.documentId, 'f-inlined:inline', 'inlined same-origin iframe ref must remain valid across subsequent snapshots')
})

test('R13 regression: persistent QuickJS trailing microtasks keep VM alive, bootstrap newPage under handoff hold unblocks browser_resume, OOPIF nested subframe preserves root metadata, and download cancel deletes entry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r13-'))
  try {
    // 1. P1 #1: Trailing microtasks after finish() in persistent QuickJS session must NOT dispose the runtime.
    const pool = createScriptSessionPool()
    try {
      const r1 = await runIsolatedScript(
        'state.x = 1; Promise.resolve().then(() => Promise.resolve().then(() => { state.y = 2 })); return "ok-1"',
        {},
        { session: 'trailing-microtask', sessionPool: pool, timeout: 10_000 },
      )
      assert.equal(r1, 'ok-1')
      const r2 = await runIsolatedScript(
        'return JSON.stringify({ x: state.x })',
        {},
        { session: 'trailing-microtask', sessionPool: pool, timeout: 10_000 },
      )
      assert.equal(r2, '{"x":1}', 'second round must reuse the live QuickJS session and retain state without "runtime is closed"')
    } finally {
      pool.dispose()
    }

    // 2. P1 #2: Bootstrap newPage(..., { skipOwnershipCheck: true }) succeeds under agentDelegatedToUser
    // while regular agent newPage() remains blocked by assertAgentControl().
    const tr = new EventEmitter()
    tr.closed = false
    tr.isSessionFresh = () => true
    tr.forgetSession = () => {}
    tr.rejectSessionPending = () => {}
    tr.send = async (method) => {
      if (method === 'Target.createTarget') return { targetId: 't-boot' }
      if (method === 'Target.attachToTarget') return { sessionId: 's-boot' }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-boot', loaderId: 'Lb', url: 'about:blank' }, childFrames: [] } }
      return {}
    }
    const gw = new CdpGateway(tr, { getOwnership: () => 'agentDelegatedToUser' })
    const ctx = createCdpContext({ gateway: gw, botId: 'r13-bot', ledgerDir: dir, downloadDir: dir })
    await ctx.initializeLedger()
    await assert.rejects(
      () => ctx.newPage('https://blocked.test/'),
      err => err?.code === BROWSER_ERROR_CODES.USER_IN_CONTROL,
      'normal agent newPage must stay blocked under handoff hold',
    )
    const bootPage = await ctx.newPage('about:blank', { openedBy: 'agent', createdInTask: false, skipOwnershipCheck: true })
    assert.equal(bootPage.targetId, 't-boot', 'bootstrap newPage must succeed so browser_resume can reopen and clear hold')

    // 3. P2 #1: Nested same-origin subframe Page.frameNavigated inside an OOPIF must NOT overwrite OOPIF root metadata.
    tr.emit('event', {
      method: 'Target.attachedToTarget',
      sessionId: 's-boot',
      params: { sessionId: 's-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: 'https://oopif.test/' }, waitingForDebugger: false },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    const rec = gw.getPageRecord('t-boot')
    rec.childSessions.get('s-oopif').frameId = 'f-oopif'
    rec.childSessions.get('s-oopif').loaderId = 'L-oopif'
    rec.childSessions.get('s-oopif').url = 'https://oopif.test/root'
    tr.emit('event', {
      method: 'Page.frameNavigated',
      sessionId: 's-oopif',
      params: { frame: { id: 'f-nested', parentId: 'f-oopif', loaderId: 'L-nested', url: 'https://oopif.test/nested' } },
    })
    const oopifChild = rec.childSessions.get('s-oopif')
    assert.equal(oopifChild.frameId, 'f-oopif', 'nested subframe must not overwrite OOPIF root frameId')
    assert.equal(oopifChild.loaderId, 'L-oopif', 'nested subframe must not overwrite OOPIF root loaderId')
    assert.equal(oopifChild.url, 'https://oopif.test/root', 'nested subframe must not overwrite OOPIF root url')
    assert.equal(rec.frames.get('f-nested')?.loaderId, 'L-nested', 'nested subframe must be tracked independently in record.frames')

    // 4. P2 #2: downloadObj.cancel() removes the download entry cleanly even without Browser.downloadProgress.
    const downloads = []
    bootPage.on('download', d => downloads.push(d))
    tr.emit('event', {
      method: 'Browser.downloadWillBegin',
      sessionId: 's-boot',
      params: { guid: 'dl-cancel-1', frameId: 'f-boot', url: 'https://dl.test/a.bin', suggestedFilename: 'a.bin' },
    })
    assert.equal(downloads.length, 1)
    await downloads[0].cancel()
    await assert.rejects(() => downloads[0].saveAs(join(dir, 'a.bin')), /cancelled/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R14 regression: OOPIF-hosted same-origin subframe uses owning OOPIF geometry for password redaction, concurrent reattach preserves live session, Page.getCookies is blocked, and audio-only media normalizes to microphone', async () => {
  // 1. P1 #1: OOPIF-hosted same-origin subframe MUST use owning OOPIF DOMSnapshot geometry (redacting passwords)
  // rather than colliding with mainCapture.geometry by process-local backendNodeId.
  const trSnap = new EventEmitter()
  trSnap.closed = false
  trSnap.isSessionFresh = () => true
  trSnap.forgetSession = () => {}
  trSnap.rejectSessionPending = () => {}
  trSnap.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-main' }
    if (method === 'Page.getFrameTree') {
      if (opts?.sessionId === 's-oopif') {
        return { frameTree: { frame: { id: 'f-oopif', loaderId: 'Lo', url: 'https://pay.test/' }, childFrames: [] } }
      }
      return { frameTree: { frame: { id: 'f-main', loaderId: 'Lm', url: 'https://shop.test/' }, childFrames: [] } }
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 1280, clientHeight: 860, pageX: 0, pageY: 0 }, cssContentSize: { width: 1280, height: 860 } }
    }
    if (method === 'DOM.getFrameOwner') {
      if (opts?.sessionId === 's-main' && params.frameId === 'f-oopif') return { backendNodeId: 10 }
      if (opts?.sessionId === 's-oopif' && params.frameId === 'f-oopif-sub') return { backendNodeId: 20 }
      return {}
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      if (opts?.sessionId === 's-main') {
        // Main renderer has a DIFFERENT non-password node with backendNodeId=42 (process-local collision!)
        return {
          strings: ['', 'INPUT', 'text', 'public-value'],
          documents: [{
            nodes: {
              backendNodeId: [42],
              nodeName: [1],
              attributes: [[2, 2]],
              inputValue: { index: [0], value: [3] },
            },
            layout: { nodeIndex: [0], bounds: [[10, 10, 100, 30]], styles: [[0, 0, 0]] },
          }],
        }
      }
      // OOPIF renderer has a password input with backendNodeId=42 (must be redacted!)
      return {
        strings: ['', 'INPUT', 'type', 'password', 'super-secret-pin'],
        documents: [{
          nodes: {
            backendNodeId: [42],
            nodeName: [1],
            attributes: [[2, 3]],
            inputValue: { index: [0], value: [4] },
          },
          layout: { nodeIndex: [0], bounds: [[10, 10, 100, 30]], styles: [[0, 0, 0]] },
        }],
      }
    }
    if (method === 'Accessibility.getFullAXTree') {
      if (opts?.sessionId === 's-main') {
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, frameId: 'f-main', childIds: ['2'] },
            { nodeId: '2', role: { value: 'Iframe' }, backendDOMNodeId: 10, childIds: [] },
          ],
        }
      }
      if (opts?.sessionId === 's-oopif' && params.frameId === 'f-oopif-sub') {
        return {
          nodes: [
            { nodeId: '10', role: { value: 'RootWebArea' }, frameId: 'f-oopif-sub', childIds: ['11'] },
            { nodeId: '11', role: { value: 'textbox' }, name: { value: 'PIN' }, value: { value: 'super-secret-pin' }, backendDOMNodeId: 42, childIds: [] },
          ],
        }
      }
      return {
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, frameId: 'f-oopif', childIds: ['2'] },
          { nodeId: '2', role: { value: 'Iframe' }, backendDOMNodeId: 20, childIds: [] },
        ],
      }
    }
    return {}
  }
  const gwSnap = new CdpGateway(trSnap)
  await gwSnap.attachPage('t-oopif-sub', { url: 'https://shop.test/' })
  trSnap.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-main',
    params: { sessionId: 's-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: 'https://pay.test/' }, waitingForDebugger: false },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  trSnap.emit('event', {
    method: 'Page.frameNavigated',
    sessionId: 's-oopif',
    params: { frame: { id: 'f-oopif-sub', parentId: 'f-oopif', loaderId: 'Lsub', url: 'https://pay.test/pin' } },
  })
  const snapEngine = new SnapshotEngine(gwSnap, new PageRefRegistry())
  const snapOut = await snapEngine.capture('t-oopif-sub', { scope: 'full_page' })
  assert.ok(!snapOut.content.includes('super-secret-pin'), `OOPIF subframe password must be redacted, got:\n${snapOut.content}`)
  assert.match(snapOut.content, /\[redacted\]/, 'OOPIF subframe password input must render [redacted]')

  // 2. P1 #2 + P2 #1: Concurrent closed-session recovery must NOT detach the already-reattached live session S2,
  // and Page.getCookies must be blocked by default.
  let attachCount = 0
  let releaseSecondFail = null
  const detachedIds = []
  const trConc = new EventEmitter()
  trConc.closed = false
  trConc.isSessionFresh = () => true
  trConc.forgetSession = () => {}
  trConc.rejectSessionPending = () => {}
  trConc.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') return { sessionId: `s-live-${++attachCount}` }
    if (method === 'Target.detachFromTarget') {
      detachedIds.push(params.sessionId)
      return {}
    }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-m', loaderId: 'L1', url: 'https://conc.test/' }, childFrames: [] } }
    if (method === 'Page.getLayoutMetrics' && opts?.sessionId === 's-live-1') {
      throw new Error('Session with given id not found')
    }
    if (method === 'Input.dispatchMouseEvent' && opts?.sessionId === 's-live-1') {
      await new Promise(resolve => { releaseSecondFail = resolve })
      throw new Error('Session with given id not found')
    }
    return { ok: true, sid: opts?.sessionId }
  }
  const gwConc = new CdpGateway(trConc)
  await gwConc.attachPage('t-conc', { url: 'https://conc.test/' })
  await assert.rejects(
    () => gwConc.send('Page.getCookies', {}, { targetId: 't-conc' }),
    err => err?.code === BROWSER_ERROR_CODES.COOKIE_READ_BLOCKED,
    'Page.getCookies must be blocked when allowCookieReads is false',
  )
  // Fire Call 2 (non-idempotent on S1, delayed failure) and Call 1 (idempotent on S1, recovers to S2).
  const call2 = gwConc.send('Input.dispatchMouseEvent', { type: 'mousePressed' }, { targetId: 't-conc' })
  const call1 = gwConc.send('Page.getLayoutMetrics', {}, { targetId: 't-conc' })
  const res1 = await call1
  assert.equal(res1.sid, 's-live-2', 'Call 1 must recover onto fresh s-live-2')
  assert.equal(gwConc.getPageRecord('t-conc')?.sessionId, 's-live-2')
  releaseSecondFail()
  await assert.rejects(call2, /Session with given id not found/)
  assert.equal(gwConc.getPageRecord('t-conc')?.sessionId, 's-live-2', 'Call 2 stale S1 failure must NOT tear down live s-live-2')
  assert.deepEqual(detachedIds, ['s-live-1'], 'only stale s-live-1 may be detached, never live s-live-2')

  // 3. P2 #2: Audio-only media permission with details.mediaTypes=['audio'] normalizes to microphone.
  assert.equal(normalizePermissionReason('media', { mediaTypes: ['audio'] }), 'microphone')
  assert.equal(normalizePermissionReason('media', { mediaTypes: ['audio', 'video'] }), 'camera')
})

test('R15 polish: connectNativeCdp closes transport on initialize failure, GuardedWebSocket handles constructor throw cleanly, and metadata host matching aligns', async (t) => {
  // 1. connectNativeCdp must close transport if gateway.initialize() fails so no WebSocket leaks.
  const server = createServer((_req, res) => { res.writeHead(404); res.end() })
  const wss = new WebSocketServer({ server, path: '/cdp-fail-init' })
  let clientClosedPromise = null
  wss.on('connection', (socket) => {
    clientClosedPromise = new Promise(resolve => socket.once('close', () => resolve(true)))
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString())
      if (msg.method === 'Target.getTargets') {
        socket.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'getTargets failed' } }))
        return
      }
      socket.send(JSON.stringify({ id: msg.id, result: {} }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const c of wss.clients) c.terminate()
    await new Promise(resolve => wss.close(() => resolve()))
    await new Promise(resolve => server.close(() => resolve()))
  })
  await assert.rejects(
    () => connectNativeCdp({ wsUrl: `ws://127.0.0.1:${server.address().port}/cdp-fail-init` }),
    /getTargets failed/,
  )
  assert.equal(await clientClosedPromise, true, 'connectNativeCdp must close underlying WebSocket transport when gateway.initialize() fails')

  // 2. GuardedWebSocket openReal() catches synchronous native WebSocket constructor throws (e.g. invalid protocols)
  // and delivers a clean close event (code 1008) instead of throwing asynchronously inside fetch().then().
  const guardNonce = 'r15-ws-guard-nonce'
  const initScript = createWsGuardInitScript({ allowLoopback: true, hasGuardProxy: false, guardNonce })
  class MockResponse {
    constructor(body) { this._body = body }
    async text() { return this._body }
  }
  class ThrowingWebSocket {
    constructor() { throw new SyntaxError('invalid subprotocol') }
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true }
  }
  class FakeCloseEvent {
    constructor(type, init = {}) {
      this.type = type
      this.code = init.code ?? 1000
      this.reason = init.reason ?? ''
      this.wasClean = Boolean(init.wasClean)
    }
  }
  let closedEvent = null
  const sandbox = {
    WebSocket: ThrowingWebSocket,
    CloseEvent: FakeCloseEvent,
    Response: MockResponse,
    URL,
    DOMException,
    location: { href: 'https://example.com/page', protocol: 'https:', origin: 'https://example.com' },
    fetch: async (url) => {
      const parsed = new URL(url)
      const target = parsed.searchParams.get('u') ?? ''
      const reqId = parsed.searchParams.get('r') ?? ''
      return new MockResponse(computeWsGuardToken(guardNonce, target, reqId))
    },
    setTimeout,
    encodeURIComponent,
  }
  sandbox.window = sandbox
  sandbox.self = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(initScript, sandbox)
  const ws = new sandbox.WebSocket('wss://example.com/socket', ['bad proto'])
  await new Promise((resolve) => {
    ws.onclose = (ev) => { closedEvent = ev; resolve() }
  })
  assert.equal(closedEvent?.code, 1008)
  assert.equal(ws.readyState, 3)

  // 3. isMetadataBrowserHost matches bare metadata and subdomains of metadata.google.internal.
  assert.equal(isMetadataBrowserHost('metadata'), true)
  assert.equal(isMetadataBrowserHost('metadata.'), true)
  assert.equal(isMetadataBrowserHost('sub.metadata.google.internal'), true)
})

test('R16 regression: attachPage reuses same-sessionId autoAttach record without overwriting childSessions or double-enabling domains', async () => {
  const tr = new EventEmitter()
  tr.closed = false
  tr.isSessionFresh = () => true
  tr.forgetSession = () => {}
  tr.rejectSessionPending = () => {}
  let pageEnableCalls = 0
  let detachCalls = 0
  tr.send = async (method, params) => {
    if (method === 'Target.attachToTarget') {
      // Simulate BotViews' synchronous Target.attachedToTarget notification BEFORE replying
      // with the identical sessionId.
      tr.emit('event', {
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 's-shared-1',
          targetInfo: { targetId: params.targetId, type: 'page', url: 'https://app.test/' },
          waitingForDebugger: false,
        },
      })
      return { sessionId: 's-shared-1' }
    }
    if (method === 'Target.detachFromTarget') {
      detachCalls += 1
      return {}
    }
    if (method === 'Page.enable') {
      pageEnableCalls += 1
      return {}
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-main', loaderId: 'L1', url: 'https://app.test/' }, childFrames: [] } }
    }
    return {}
  }

  const gw = new CdpGateway(tr)
  const rec = await gw.attachPage('t-sync', { url: 'https://app.test/' })
  assert.equal(rec.sessionId, 's-shared-1')
  assert.equal(detachCalls, 0, 'same-sessionId attach must never detach the live session')
  assert.equal(pageEnableCalls, 1, 'Page.enable must run only once, never duplicated by attachPage')

  // Verify CdpPage.evaluateFocusedWriteTarget hops from focused cross-origin <iframe> to OOPIF childSession
  // using world.executionContextId + DOM.describeNode -> child.frameId.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r16-oopif-focus-'))
  try {
    const trFocus = new EventEmitter()
    trFocus.closed = false
    trFocus.isSessionFresh = () => true
    trFocus.forgetSession = () => {}
    trFocus.rejectSessionPending = () => {}
    trFocus.send = async (method, params, opts) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't-f', type: 'page', url: 'https://merchant.test/checkout' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's-root' }
      if (method === 'Page.getFrameTree') {
        if (opts?.sessionId === 's-oopif') {
          return { frameTree: { frame: { id: 'f-oopif', loaderId: 'Lo', url: 'https://pay.thirdparty.test/card' }, childFrames: [] } }
        }
        return { frameTree: { frame: { id: 'f-root', loaderId: 'Lr', url: 'https://merchant.test/checkout' }, childFrames: [] } }
      }
      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: opts?.sessionId === 's-oopif' ? 202 : 101 }
      }
      if (method === 'Runtime.evaluate') {
        assert.equal(Number.isInteger(params.contextId), true, 'Runtime.evaluate contextId must be an integer executionContextId')
        if (opts?.sessionId === 's-root' && params.returnByValue) {
          return { result: { value: { kind: 'cross-origin-frame' } } }
        }
        if (opts?.sessionId === 's-root' && !params.returnByValue) {
          return { result: { objectId: 'obj-iframe-1' } }
        }
        if (opts?.sessionId === 's-oopif' && params.returnByValue) {
          return {
            result: {
              value: {
                kind: 'result',
                action: { kind: 'payment', label: 'Pay now', origin: 'https://pay.thirdparty.test', host: 'pay.thirdparty.test' },
              },
            },
          }
        }
      }
      if (method === 'DOM.describeNode' && params.objectId === 'obj-iframe-1') {
        return { node: { frameId: 'f-oopif', backendNodeId: 55 } }
      }
      return {}
    }
    const gwFocus = new CdpGateway(trFocus)
    await gwFocus.attachPage('t-f', { url: 'https://merchant.test/checkout' })
    trFocus.emit('event', {
      method: 'Target.attachedToTarget',
      sessionId: 's-root',
      params: { sessionId: 's-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: 'https://pay.thirdparty.test/card' }, waitingForDebugger: false },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    const cdpCtx = createCdpContext({ gateway: gwFocus, botId: 'r16-focus', ledgerDir: dir, browserInstanceId: 'inst-r16' })
    await cdpCtx.initializeLedger()
    const focused = await cdpCtx.pages()[0].evaluateFocusedWriteTarget(() => null, 'https://merchant.test/checkout')
    assert.equal(focused?.sessionId, 's-oopif')
    assert.equal(focused?.frameId, 'f-oopif')
    assert.equal(focused?.action?.kind, 'payment')
    assert.equal(focused?.action?.host, 'pay.thirdparty.test')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R17 regression: resolver rebinds cached refs after root reattach, OOPIF documentUpdated invalidates nested subframes, dialogClosed checks sessionId, and ledger stages atomically', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r17-'))
  try {
    // 1. P1 + P2 #2 + P2 #3: Root reattach ref sessionId rebind, OOPIF nested subframe documentUpdated invalidation,
    // and Page.javascriptDialogClosed sessionId matching.
    let attachSeq = 0
    const tr = new EventEmitter()
    tr.closed = false
    tr.isSessionFresh = () => true
    tr.forgetSession = () => {}
    tr.rejectSessionPending = () => {}
    tr.send = async (method, params, opts) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't-r17', type: 'page', url: 'https://r17.test/' }] }
      if (method === 'Target.attachToTarget') return { sessionId: `s-root-${++attachSeq}` }
      if (method === 'Page.getFrameTree') {
        if (opts?.sessionId === 's-oopif') {
          return { frameTree: { frame: { id: 'f-oopif', loaderId: 'Lo', url: 'https://cross.test/' }, childFrames: [] } }
        }
        return {
          frameTree: {
            frame: { id: 'f-main', loaderId: 'Lm', url: 'https://r17.test/' },
            childFrames: [
              { frame: { id: 'f-same', parentId: 'f-main', loaderId: 'Ls', url: 'https://r17.test/sub' } },
            ],
          },
        }
      }
      return {}
    }
    const gw = new CdpGateway(tr)
    await gw.attachPage('t-r17', { url: 'https://r17.test/' })
    tr.emit('event', {
      method: 'Target.attachedToTarget',
      sessionId: 's-root-1',
      params: { sessionId: 's-oopif', targetInfo: { targetId: 'f-oopif', type: 'iframe', url: 'https://cross.test/' }, waitingForDebugger: false },
    })
    await new Promise(resolve => setTimeout(resolve, 15))
    tr.emit('event', {
      method: 'Page.frameNavigated',
      sessionId: 's-oopif',
      params: { frame: { id: 'f-oopif-sub', parentId: 'f-oopif', loaderId: 'Lsub', url: 'https://cross.test/inner' } },
    })

    const cdpCtx = createCdpContext({ gateway: gw, botId: 'r17-bot', ledgerDir: dir, browserInstanceId: 'inst-r17' })
    await cdpCtx.initializeLedger()

    // Register refs across main, same-origin subframe, OOPIF root, and nested OOPIF subframe.
    cdpCtx.refRegistry.replace('t-r17', [
      { backendNodeId: 11, frameId: 'f-main', sessionId: 's-root-1', documentId: 'doc-m', frameProvenance: 'main', role: 'button', name: 'Main' },
      { backendNodeId: 12, frameId: 'f-same', sessionId: 's-root-1', documentId: 'doc-s', frameProvenance: 'same-origin', role: 'button', name: 'Sub' },
      { backendNodeId: 13, frameId: 'f-oopif', sessionId: 's-oopif', documentId: 'doc-o', frameProvenance: 'oopif', role: 'button', name: 'Cross' },
      { backendNodeId: 14, frameId: 'f-oopif-sub', sessionId: 's-oopif', documentId: 'doc-os', frameProvenance: 'same-origin', role: 'button', name: 'CrossSub' },
    ])

    // P2 #2: DOM.documentUpdated on s-oopif must invalidate BOTH f-oopif (e3) AND nested f-oopif-sub (e4), keeping e1/e2 intact.
    tr.emit('event', { method: 'DOM.documentUpdated', sessionId: 's-oopif', params: {} })
    assert.equal(cdpCtx.refRegistry.hasActive('t-r17', 'e1'), true)
    assert.equal(cdpCtx.refRegistry.hasActive('t-r17', 'e2'), true)
    assert.equal(cdpCtx.refRegistry.hasActive('t-r17', 'e3'), false, 'OOPIF root ref must be invalidated on OOPIF documentUpdated')
    assert.equal(cdpCtx.refRegistry.hasActive('t-r17', 'e4'), false, 'nested OOPIF subframe ref must be invalidated on OOPIF documentUpdated')

    // P2 #3: Stale Page.javascriptDialogClosed from another session (s-oopif) must NOT clear open dialog on s-root-1.
    tr.emit('event', {
      method: 'Page.javascriptDialogOpening',
      sessionId: 's-root-1',
      params: { type: 'confirm', message: 'Confirm?', url: 'https://r17.test/' },
    })
    assert.ok(gw.getOpenDialog('t-r17'))
    tr.emit('event', { method: 'Page.javascriptDialogClosed', sessionId: 's-oopif', params: { result: false } })
    assert.ok(gw.getOpenDialog('t-r17'), 'dialogClosed from unrelated session must not clear active dialog')
    tr.emit('event', { method: 'Page.javascriptDialogClosed', sessionId: 's-root-1', params: { result: true } })
    assert.equal(gw.getOpenDialog('t-r17'), null, 'dialogClosed from owning session must clear active dialog')

    // P1: Transient root detach + reattach moves root sessionId s-root-1 -> s-root-2;
    // resolver.resolve() must rebind live main & same-origin refs to s-root-2 and fail detached OOPIF ref with STALE_REF.
    cdpCtx.refRegistry.merge('t-r17', [
      { backendNodeId: 15, frameId: 'f-oopif', sessionId: 's-oopif', documentId: 'doc-o2', frameProvenance: 'oopif', role: 'button', name: 'Cross2' },
    ])
    tr.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-root-1', targetId: 't-r17' } })
    const rMain = await cdpCtx.resolver.resolve('t-r17', 'e1')
    const rSame = await cdpCtx.resolver.resolve('t-r17', 'e2')
    assert.equal(rMain.sessionId, 's-root-2', 'main-frame ref must rebind to live reattached root session s-root-2')
    assert.equal(rSame.sessionId, 's-root-2', 'same-origin subframe ref must rebind to live reattached root session s-root-2')
    await assert.rejects(
      () => cdpCtx.resolver.resolve('t-r17', 'e5'),
      err => err?.code === BROWSER_ERROR_CODES.STALE_REF && err?.retryability === 'permanent',
      'detached OOPIF ref must throw permanent DSB_BROWSER_STALE_REF rather than dispatching to dead session',
    )

    // 2. P2 #1: Atomic hard-link ledger commit leaves zero stray .tmp files on disk.
    const { readdirSync } = await import('node:fs')
    const ledger = new PageLedgerStore({ dir, botId: 'r17-atomic', browserInstanceId: 'inst-atomic' })
    await ledger.syncTargets([{ targetId: 't-a', url: 'https://a.test/', openedBy: 'agent', createdInTask: true }])
    await ledger.flush()
    const files = readdirSync(dir)
    assert.equal(files.some(f => f.endsWith('.tmp')), false, `ledger must leave zero .tmp files, found: ${files.join(', ')}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R18 regression: slow pendingPopup keeps agent provenance, in-flight idempotent detach auto-reattaches, and unmapped context downloads cancel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r18-'))
  try {
    // 1. P2 #3: In-flight idempotent Page.getFrameTree aborted by transient root Target.detachedFromTarget
    // auto-reattaches and replays on s-2, while Target.targetDestroyed does NOT reattach.
    let attachSeq = 0
    let frameTreeInFlightReject = null
    let frameTreeAttempts = 0
    const pendingBySession = new Map()
    const tr = new EventEmitter()
    tr.closed = false
    tr.isSessionFresh = () => true
    tr.forgetSession = () => {}
    tr.rejectSessionPending = (sid, err) => {
      const list = pendingBySession.get(sid) ?? []
      pendingBySession.delete(sid)
      for (const rej of list) rej(err)
    }
    tr.send = async (method, params, opts) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't-r18', type: 'page', url: 'https://r18.test/' }] }
      if (method === 'Target.attachToTarget') return { sessionId: `s-${++attachSeq}` }
      if (method === 'Page.getFrameTree') {
        frameTreeAttempts += 1
        if (opts?.sessionId === 's-1' && frameTreeAttempts === 2) {
          return await new Promise((_resolve, reject) => {
            frameTreeInFlightReject = reject
            const list = pendingBySession.get('s-1') ?? []
            list.push(reject)
            pendingBySession.set('s-1', list)
          })
        }
        return { frameTree: { frame: { id: 'f-main', loaderId: `L-${opts?.sessionId}`, url: 'https://r18.test/' }, childFrames: [] } }
      }
      return {}
    }
    const gw = new CdpGateway(tr)
    await gw.attachPage('t-r18', { url: 'https://r18.test/' })
    const inFlightRead = gw.send('Page.getFrameTree', {}, { targetId: 't-r18' })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(frameTreeInFlightReject, 'Page.getFrameTree should be in flight on s-1')
    tr.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-1', targetId: 't-r18' } })
    const recoveredTree = await inFlightRead
    assert.equal(recoveredTree.frameTree.frame.loaderId, 'L-s-2', 'in-flight idempotent command must transparently reattach to s-2')
    // Now destroy target and confirm no reattach occurs.
    const attachesBeforeDestroy = attachSeq
    tr.emit('event', { method: 'Target.targetDestroyed', params: { targetId: 't-r18' } })
    assert.equal(gw.getPageRecord('t-r18'), null)
    assert.equal(attachSeq, attachesBeforeDestroy)

    // 2. P2 #2: Slow target="_blank" pendingPopup retains agent provenance even after #agentDrivingTargets expires.
    const closedTargets = []
    const trSlow = new EventEmitter()
    trSlow.closed = false
    trSlow.isSessionFresh = () => true
    trSlow.forgetSession = () => {}
    trSlow.rejectSessionPending = () => {}
    trSlow.send = async (method, params) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't-opener', type: 'page', url: 'https://r18.test/' }] }
      if (method === 'Target.attachToTarget') return { sessionId: `s-${params.targetId}` }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-op', loaderId: 'L1', url: 'https://r18.test/' }, childFrames: [] } }
      if (method === 'Target.closeTarget') { closedTargets.push(params.targetId); return { success: true } }
      return {}
    }
    const gwSlow = new CdpGateway(trSlow)
    await gwSlow.attachPage('t-opener', { url: 'https://r18.test/' })
    const slowCtx = createCdpContext({ gateway: gwSlow, botId: 'r18-slow', ledgerDir: dir, browserInstanceId: 'inst-r18-slow' })
    await slowCtx.initializeLedger()
    slowCtx._markAgentAction('t-opener', 30)
    gwSlow.emit('pageAttached', {
      info: { targetId: 't-slow-pop', type: 'page', openerId: 't-opener', url: '' },
    })
    // Wait past the 30ms driving window BEFORE the slow server commits the popup URL.
    await new Promise(resolve => setTimeout(resolve, 60))
    gwSlow.emit('targetInfoChanged', { targetId: 't-slow-pop', type: 'page', openerId: 't-opener', url: 'https://slow.test/report' })
    assert.ok(slowCtx.pages().some(p => p.targetId === 't-slow-pop'), 'slow popup must surface after commit')
    await slowCtx.finishTask({ keep: false })
    assert.ok(closedTargets.includes('t-slow-pop'), 'slow agent-opened popup must retain createdInTask provenance and close on finishTask')

    // 3. P1: Unmapped stray context-level download is cancelled by session rather than dropped.
    const { createSession } = await import('../src/host/browser/session.js')
    const canceledDownloads = []
    const trDl = new EventEmitter()
    trDl.closed = false
    trDl.isSessionFresh = () => true
    trDl.forgetSession = () => {}
    trDl.rejectSessionPending = () => {}
    trDl.send = async (method, params) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't-dl', type: 'page', url: 'https://dl.test/' }] }
      if (method === 'Target.attachToTarget') return { sessionId: 's-dl' }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-dl', loaderId: 'Ld', url: 'https://dl.test/' }, childFrames: [] } }
      if (method === 'Browser.cancelDownload') { canceledDownloads.push(params.guid); return {} }
      return {}
    }
    const gwDl = new CdpGateway(trDl)
    await gwDl.attachPage('t-dl', { url: 'https://dl.test/' })
    const dlCtx = createCdpContext({ gateway: gwDl, botId: 'r18-dl', ledgerDir: dir, downloadDir: dir, browserInstanceId: 'inst-r18-dl' })
    await dlCtx.initializeLedger()
    const sess = createSession({
      context: dlCtx,
      page: dlCtx.pages()[0],
      botId: 'r18-dl',
      userDataDir: dir,
      downloadDir: async () => dir,
    })
    // Emit unmapped download (no matching targetId/frameId) with no active action -> session must cancel it!
    gwDl.emit('Browser.downloadWillBegin', { guid: 'guid-stray-1', url: 'https://dl.test/stray.bin', suggestedFilename: 'stray.bin' })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.ok(canceledDownloads.includes('guid-stray-1'), 'stray unmapped context download must be cancelled by session')
    await sess.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('R19 regression: 3-arg Document.prototype.open WS guard, GuardedWebSocket target/InvalidStateError, attachPage destroy race, pacOnly fail-closed, and top-down OOPIF scroll', async () => {
  // 1. P1 + P2 #2: Document.prototype.open 3-arg popup synchronously installs GuardedWebSocket;
  // GuardedWebSocket throws InvalidStateError on early send() and retargets addEventListener event.target to proxy.
  const guardNonce = 'r19-ws-guard-nonce'
  const initScript = createWsGuardInitScript({ allowLoopback: true, hasGuardProxy: false, guardNonce })
  class FakeResponse {
    constructor(body) { this._body = body }
    async text() { return this._body }
  }
  const msgListeners = []
  class FakeNativeWS {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.binaryType = 'blob'
      this._listeners = []
      setTimeout(() => {
        const openEv = { type: 'open', target: this, currentTarget: this }
        this.onopen?.(openEv)
        const msgEv = { type: 'message', data: 'hi', target: this, currentTarget: this }
        this.onmessage?.(msgEv)
        for (const l of this._listeners) {
          if (l.type === 'message') l.fn(msgEv)
        }
      }, 5)
    }
    send() {}
    close() { this.readyState = 3 }
    addEventListener(type, fn) { this._listeners.push({ type, fn }); msgListeners.push({ type, fn }) }
    removeEventListener(type, fn) {
      for (let i = this._listeners.length - 1; i >= 0; i -= 1) {
        if (this._listeners[i].type === type && this._listeners[i].fn === fn) this._listeners.splice(i, 1)
      }
    }
    dispatchEvent() { return true }
  }
  class FakeCloseEvent {
    constructor(type, init = {}) { this.type = type; this.code = init.code ?? 1000 }
  }
  const popupWin = {
    WebSocket: FakeNativeWS,
    CloseEvent: FakeCloseEvent,
    Response: FakeResponse,
    URL,
    DOMException,
    location: { href: 'about:blank', protocol: 'about:', origin: 'null' },
    fetch: async () => new FakeResponse('block'),
    setTimeout,
    encodeURIComponent,
  }
  popupWin.window = popupWin
  function FakeDocument() {}
  FakeDocument.prototype.open = function open() { return popupWin }
  const sandbox = {
    WebSocket: FakeNativeWS,
    CloseEvent: FakeCloseEvent,
    Response: FakeResponse,
    Document: FakeDocument,
    document: new FakeDocument(),
    URL,
    DOMException,
    location: { href: 'https://r19.example/', protocol: 'https:', origin: 'https://r19.example' },
    fetch: async (url) => {
      const parsed = new URL(url)
      return new FakeResponse(computeWsGuardToken(guardNonce, parsed.searchParams.get('u') ?? '', parsed.searchParams.get('r') ?? ''))
    },
    setTimeout,
    encodeURIComponent,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(initScript, sandbox)

  const openedPopup = sandbox.document.open('about:blank', '_blank', '')
  assert.equal(openedPopup.WebSocket.__dsbGuarded, true, '3-arg Document.prototype.open must synchronously guard returned WindowProxy.WebSocket')

  const ws = new sandbox.WebSocket('wss://r19.example/stream')
  assert.throws(
    () => ws.send('too-early'),
    err => err?.name === 'InvalidStateError',
    'GuardedWebSocket.send() before preflight must throw InvalidStateError',
  )
  const seenTargets = []
  const onMsg = (ev) => { seenTargets.push(ev.target === ws && ev.currentTarget === ws) }
  ws.addEventListener('message', onMsg)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(seenTargets, [true], 'addEventListener callback must observe event.target === proxy and event.currentTarget === proxy')
  ws.removeEventListener('message', onMsg)

  // 2. P2 #4: attachPage detaches and rejects without leaving ghost pageSession if Target.targetDestroyed arrives mid-attach.
  let releaseAttach = null
  const detached = []
  const trRace = new EventEmitter()
  trRace.closed = false
  trRace.isSessionFresh = () => true
  trRace.forgetSession = () => {}
  trRace.rejectSessionPending = () => {}
  trRace.send = async (method, params) => {
    if (method === 'Target.attachToTarget') {
      return await new Promise(resolve => { releaseAttach = () => resolve({ sessionId: 's-ghost' }) })
    }
    if (method === 'Target.detachFromTarget') {
      detached.push(params.sessionId)
      return {}
    }
    return {}
  }
  const gwRace = new CdpGateway(trRace)
  const attachP = gwRace.attachPage('t-dying', { url: 'https://r19.example/' })
  await new Promise(resolve => setTimeout(resolve, 5))
  trRace.emit('event', { method: 'Target.targetDestroyed', params: { targetId: 't-dying' } })
  releaseAttach()
  await assert.rejects(attachP, err => err?.code === BROWSER_ERROR_CODES.TARGET_CLOSED)
  assert.equal(gwRace.getPageRecord('t-dying'), null, 'destroyed target must not leave ghost record in #pageSessions')
  assert.deepEqual(detached, ['s-ghost'], 'session returned after Target.targetDestroyed must be detached immediately')

  // 3. P2 #3: pacOnly navigation guard fails closed when both browser-level and per-session Fetch.enable fail.
  const trPacFail = new EventEmitter()
  trPacFail.closed = false
  trPacFail.isSessionFresh = () => true
  trPacFail.forgetSession = () => {}
  trPacFail.rejectSessionPending = () => {}
  trPacFail.send = async (method) => {
    if (method === 'Fetch.enable') throw new Error('Fetch domain unavailable')
    if (method === 'Target.attachToTarget') return { sessionId: 's-pac-fail' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-pf', loaderId: 'L1', url: 'https://r19.example/' }, childFrames: [] } }
    return {}
  }
  const gwPacFail = new CdpGateway(trPacFail)
  const disposePac = installCdpNavigationGuard(gwPacFail, { pacOnly: true, hasGuardProxy: false })
  assert.equal(await disposePac.enableBrowserFetch(), false)
  await assert.rejects(
    () => gwPacFail.attachPage('t-pf', { url: 'https://r19.example/' }),
    /Fetch domain unavailable/,
    'pacOnly attachPage must fail closed when both browser and per-session Fetch.enable fail',
  )
  assert.equal(gwPacFail.getPageRecord('t-pf'), null)
  disposePac()

  // 4. P2 #1: ElementResolver.computeActionPoint scrolls nested OOPIF host iframes top-down and rejects out-of-viewport points.
  const scrollOrder = []
  const trScroll = new EventEmitter()
  trScroll.closed = false
  trScroll.isSessionFresh = () => true
  trScroll.forgetSession = () => {}
  trScroll.rejectSessionPending = () => {}
  trScroll.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-root' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-root', loaderId: 'Lr', url: 'https://r19.example/' }, childFrames: [] } }
    if (method === 'DOM.getFrameOwner') {
      if (opts?.sessionId === 's-root' && params.frameId === 'f-outer') return { backendNodeId: 100 }
      if (opts?.sessionId === 's-outer' && params.frameId === 'f-inner') return { backendNodeId: 200 }
    }
    if (method === 'DOM.scrollIntoViewIfNeeded') {
      scrollOrder.push(`${opts?.sessionId}:${params.backendNodeId}`)
      return {}
    }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-leaf' } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 101 }
    if (method === 'Runtime.callFunctionOn') return { result: { value: { ok: true, x: 20, y: 30, width: 40, height: 20 } } }
    if (method === 'DOM.getContentQuads') {
      // Simulate still-offscreen iframe at y=1400 in an 860px viewport!
      if (params.backendNodeId === 100) return { quads: [[0, 1400, 300, 1400, 300, 1600, 0, 1600]] }
      if (params.backendNodeId === 200) return { quads: [[0, 10, 200, 10, 200, 100, 0, 100]] }
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { clientWidth: 1280, clientHeight: 860, pageX: 0, pageY: 0 } }
    }
    return {}
  }
  const gwScroll = new CdpGateway(trScroll)
  const recScroll = await gwScroll.attachPage('t-scroll', { url: 'https://r19.example/' })
  recScroll.childSessions.set('s-outer', { sessionId: 's-outer', targetId: 'f-outer', frameId: 'f-outer', parentSessionId: 's-root', provenance: 'oopif' })
  recScroll.childSessions.set('s-inner', { sessionId: 's-inner', targetId: 'f-inner', frameId: 'f-inner', parentSessionId: 's-outer', provenance: 'oopif' })
  const resolverScroll = new ElementResolver(gwScroll, new PageRefRegistry())
  await assert.rejects(
    () => resolverScroll.computeActionPoint({
      targetId: 't-scroll',
      sessionId: 's-inner',
      frameId: 'f-inner',
      backendNodeId: 300,
      ref: 'e9',
    }, { checkClickability: true }),
    err => err?.code === BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND,
    'computeActionPoint must reject out-of-viewport subframe click points instead of dispatching blind coordinates',
  )
  assert.deepEqual(
    scrollOrder,
    ['s-root:100', 's-outer:200', 's-inner:300'],
    'nested OOPIF owners must scroll top-down from root to leaf',
  )
})

test('R20 regression: hasGuardProxy skips JS WS shim injection, GuardedWebSocket allows strict-mode wrapping & fires close on early close()', async () => {
  // 1. P1: installCdpNavigationGuard with hasGuardProxy: true must NOT inject Page.addScriptToEvaluateOnNewDocument.
  const sentMethods = []
  const trProxy = new EventEmitter()
  trProxy.closed = false
  trProxy.isSessionFresh = () => true
  trProxy.forgetSession = () => {}
  trProxy.rejectSessionPending = () => {}
  trProxy.send = async (method) => {
    sentMethods.push(method)
    if (method === 'Target.attachToTarget') return { sessionId: 's-gp' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-gp', loaderId: 'L1', url: 'https://r20.example/' }, childFrames: [] } }
    return {}
  }
  const gwProxy = new CdpGateway(trProxy)
  const disposeGp = installCdpNavigationGuard(gwProxy, { pacOnly: false, hasGuardProxy: true })
  await disposeGp.enableBrowserFetch()
  await gwProxy.attachPage('t-gp', { url: 'https://r20.example/' })
  assert.equal(
    sentMethods.includes('Page.addScriptToEvaluateOnNewDocument'),
    false,
    'hasGuardProxy mode must not inject JS WebSocket/DOM init-script shim onto pages',
  )
  disposeGp()

  // 2. P1 (pacOnly mode): GuardedWebSocket own methods are writable/configurable in strict mode,
  // and calling ws.close() before preflight resolves fires synthetic CloseEvent instead of hanging.
  const guardNonce = 'r20-ws-guard-nonce'
  const initScript = createWsGuardInitScript({ allowLoopback: true, hasGuardProxy: false, guardNonce })
  class FakeCloseEvent {
    constructor(type, init = {}) {
      this.type = type
      this.code = init.code ?? 1000
      this.reason = init.reason ?? ''
      this.wasClean = Boolean(init.wasClean)
    }
  }
  class FakeWS {
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true }
  }
  let releasePreflight = null
  const sandbox = {
    WebSocket: FakeWS,
    CloseEvent: FakeCloseEvent,
    Response: class { async text() { return '' } },
    URL,
    DOMException,
    location: { href: 'https://r20.example/', protocol: 'https:', origin: 'https://r20.example' },
    fetch: () => new Promise(resolve => { releasePreflight = resolve }),
    setTimeout,
    encodeURIComponent,
  }
  sandbox.window = sandbox
  sandbox.globalThis = sandbox
  runInNewContext(initScript, sandbox)
  const res = runInNewContext(`
    'use strict';
    const ws = new WebSocket('wss://r20.example/early');
    ws.send = () => 'strict-override-ok';
    const overridden = ws.send();
    let closeInfo = null;
    const closedP = new Promise(resolve => {
      ws.addEventListener('close', (ev) => {
        closeInfo = { code: ev.code, reason: ev.reason, sameTarget: ev.target === ws, readyState: ws.readyState };
        resolve(closeInfo);
      });
    });
    ws.close(1000, 'user-cancel');
    ({ overridden, closedP });
  `, sandbox)
  assert.equal(res.overridden, 'strict-override-ok', 'strict-mode assignment to ws.send must succeed on GuardedWebSocket')
  const closeInfo = await res.closedP
  assert.deepEqual({ ...closeInfo }, { code: 1000, reason: 'user-cancel', sameTarget: true, readyState: 3 })
  releasePreflight?.({ text: async () => '' })
})

test('R21 regression: attachPage _setupPromise serializes send() behind navigation guard, failed paused guards never resume target, and guardChildFrames re-guards post-navigation cross-origin iframes', async () => {
  // 1. P1: Concurrent gateway.send() during attachPage() MUST await #onNavigationGuard before sending Page.navigate.
  let releaseGuard = null
  const order = []
  const trOrder = new EventEmitter()
  trOrder.closed = false
  trOrder.isSessionFresh = () => true
  trOrder.forgetSession = () => {}
  trOrder.rejectSessionPending = () => {}
  trOrder.send = async (method) => {
    order.push(method)
    if (method === 'Target.attachToTarget') return { sessionId: 's-order' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-ord', loaderId: 'L1', url: 'about:blank' }, childFrames: [] } }
    return {}
  }
  const gwOrder = new CdpGateway(trOrder)
  gwOrder.setNavigationGuard(async () => {
    order.push('guard:start')
    await new Promise(resolve => { releaseGuard = resolve })
    order.push('guard:done')
  })
  const attachP = gwOrder.attachPage('t-order', { url: 'about:blank' })
  // Yield until attachPage has registered record and entered #onNavigationGuard.
  while (!releaseGuard) await new Promise(resolve => setTimeout(resolve, 2))
  assert.ok(gwOrder.getPageRecord('t-order'), 'record is inserted during setup')
  const navP = gwOrder.send('Page.navigate', { url: 'https://r21.example/' }, { targetId: 't-order' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(order.includes('Page.navigate'), false, 'Page.navigate must not dispatch before #onNavigationGuard resolves')
  releaseGuard()
  await Promise.all([attachP, navP])
  assert.ok(order.indexOf('guard:done') < order.indexOf('Page.navigate'), 'guard:done must precede Page.navigate')

  // 2. P1 + P2: Paused Page, OOPIF, and Worker targets with failing guards MUST NEVER receive Runtime.runIfWaitingForDebugger.
  const sentFail = []
  const trFail = new EventEmitter()
  trFail.closed = false
  trFail.isSessionFresh = () => true
  trFail.forgetSession = () => {}
  trFail.rejectSessionPending = () => {}
  trFail.send = async (method, params, opts) => {
    sentFail.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: 's-parent' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-parent', loaderId: 'Lp', url: 'https://r21.example/' }, childFrames: [] } }
    return {}
  }
  const gwFail = new CdpGateway(trFail)
  await gwFail.attachPage('t-parent', { url: 'https://r21.example/' })
  gwFail.setNavigationGuard(async () => { throw new Error('mandatory nav guard failed') })
  gwFail.setWorkerGuard(async () => { throw new Error('mandatory worker guard failed') })

  // 2a. Paused popup page
  trFail.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-paused-page',
      targetInfo: { targetId: 't-paused-page', type: 'page', url: 'https://evil.example/' },
      waitingForDebugger: true,
    },
  })
  // 2b. Paused OOPIF iframe under t-parent
  trFail.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-parent',
    params: {
      sessionId: 's-paused-oopif',
      targetInfo: { targetId: 'f-paused-oopif', type: 'iframe', url: 'https://evil-frame.example/' },
      waitingForDebugger: true,
    },
  })
  // 2c. Paused dedicated worker
  trFail.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-parent',
    params: {
      sessionId: 's-paused-worker',
      targetInfo: { targetId: 'w-paused', type: 'worker', url: 'https://evil.example/w.js' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  const resumedSessions = sentFail.filter(c => c.method === 'Runtime.runIfWaitingForDebugger').map(c => c.sessionId)
  assert.deepEqual(resumedSessions, [], 'failed guards on paused page/OOPIF/worker must NEVER send Runtime.runIfWaitingForDebugger')
  assert.ok(sentFail.some(c => c.method === 'Target.closeTarget' && c.params?.targetId === 't-paused-page'))
  assert.ok(sentFail.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-paused-page'))
  assert.ok(sentFail.some(c => c.method === 'Runtime.terminateExecution' && c.sessionId === 's-paused-oopif'))
  assert.ok(sentFail.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-paused-oopif'))
  assert.ok(sentFail.some(c => c.method === 'Runtime.terminateExecution' && c.sessionId === 's-paused-worker'))
  assert.ok(sentFail.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-paused-worker'))
  assert.equal(gwFail.getPageRecord('t-paused-page'), null)
  assert.equal(gwFail.getPageRecord('t-parent'), null, 'failing OOPIF/dedicated-worker guard closes owning page fail-closed')
  assert.ok(sentFail.some(c => c.method === 'Target.closeTarget' && c.params?.targetId === 't-parent'))
  assert.equal(gwFail.getWorkerSession('s-paused-worker'), null)

  // 3. P2: guardChildFrames() must NOT cache cross-origin WindowProxy that initially threw SecurityError.
  let crossOrigin = true
  class ChildWs {
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
    dispatchEvent() { return true }
  }
  const childFrameWin = {
    location: { protocol: 'about:', origin: 'null', href: 'about:blank' },
    document: { baseURI: 'about:blank' },
    CloseEvent: class CloseEvent { constructor(type, init) { this.type = type; Object.assign(this, init) } },
    open: () => null,
    length: 0,
  }
  let childWsRef = ChildWs
  Object.defineProperty(childFrameWin, 'WebSocket', {
    configurable: true,
    enumerable: true,
    get() {
      if (crossOrigin) throw new Error('SecurityError: Blocked a frame with origin')
      return childWsRef
    },
    set(v) { childWsRef = v },
  })
  function FakeNode() {}
  FakeNode.prototype.appendChild = function appendChild(x) { return x }
  const sbFrames = {
    WebSocket: ChildWs,
    CloseEvent: childFrameWin.CloseEvent,
    Response: class { async text() { return '' } },
    Node: FakeNode,
    URL,
    DOMException,
    location: { href: 'https://r21.example/', protocol: 'https:', origin: 'https://r21.example' },
    fetch: async () => ({ text: async () => '' }),
    setTimeout,
    encodeURIComponent,
    length: 1,
    0: childFrameWin,
  }
  sbFrames.window = sbFrames
  sbFrames.globalThis = sbFrames
  runInNewContext(createWsGuardInitScript({ allowLoopback: true, guardNonce: 'r21-frames' }), sbFrames)
  // Initial install ran while childFrameWin was cross-origin (threw SecurityError).
  // Now navigate the iframe to same-origin / about:blank and trigger a DOM mutation:
  crossOrigin = false
  assert.equal(Boolean(childFrameWin.WebSocket.__dsbGuarded), false, 'not yet guarded before post-navigation trigger')
  const parentNode = new sbFrames.Node()
  parentNode.appendChild({})
  assert.equal(childFrameWin.WebSocket.__dsbGuarded, true, 'post-navigation same-origin WindowProxy must be guarded on next guardChildFrames pass')
})

test('R22 regression: stderr drain prevents pipe deadlock, graceful close waits past Browser.close, transport abort/timeout keeps error code, handoff saves downloads, and worker exceptionDetails fails closed', async () => {
  // 1. P2 #1: CdpTransport.connect() preserves exact AbortSignal reason and CDP_TIMEOUT without unhandled ws errors.
  const hangingServer = createServer(() => { /* hold TCP connection open without WS upgrade */ })
  await new Promise(resolve => hangingServer.listen(0, '127.0.0.1', resolve))
  const hangingPort = hangingServer.address().port
  try {
    const tAbort = new CdpTransport()
    const ac = new AbortController()
    const customAbortErr = new Error('custom-r22-abort')
    setTimeout(() => ac.abort(customAbortErr), 30)
    await assert.rejects(
      () => tAbort.connect(`ws://127.0.0.1:${hangingPort}/hang`, { connectTimeoutMs: 5_000, signal: ac.signal }),
      err => err === customAbortErr,
      'AbortSignal must preserve exact abort reason instead of TARGET_CLOSED',
    )

    const tTimeout = new CdpTransport()
    await assert.rejects(
      () => tTimeout.connect(`ws://127.0.0.1:${hangingPort}/hang`, { connectTimeoutMs: 50 }),
      err => err?.code === BROWSER_ERROR_CODES.CDP_TIMEOUT,
      'connectTimeoutMs must reject with CDP_TIMEOUT instead of TARGET_CLOSED',
    )
    // Allow any trailing terminated-socket error events to settle without crashing the test process.
    await new Promise(resolve => setTimeout(resolve, 40))
  } finally {
    hangingServer.closeAllConnections?.()
    await new Promise(resolve => hangingServer.close(resolve))
  }

  // 2. P2 #3: pacOnly worker guard rejects when Runtime.evaluate returns exceptionDetails -> worker never resumed.
  const sentWorker = []
  const trWorker = new EventEmitter()
  trWorker.closed = false
  trWorker.isSessionFresh = () => true
  trWorker.forgetSession = () => {}
  trWorker.rejectSessionPending = () => {}
  trWorker.send = async (method, params, opts) => {
    sentWorker.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: 's-wparent' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-wp', loaderId: 'L1', url: 'https://r22.example/' }, childFrames: [] } }
    if (method === 'Runtime.evaluate' && opts?.sessionId === 's-wbad') {
      return { result: { type: 'object', subtype: 'error' }, exceptionDetails: { text: 'Uncaught ReferenceError: boom' } }
    }
    return {}
  }
  const gwWorker = new CdpGateway(trWorker)
  const disposeWorkerGuard = installCdpNavigationGuard(gwWorker, { pacOnly: true, hasGuardProxy: false })
  await disposeWorkerGuard.enableBrowserFetch()
  await gwWorker.attachPage('t-wparent', { url: 'https://r22.example/' })
  trWorker.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-wparent',
    params: {
      sessionId: 's-wbad',
      targetInfo: { targetId: 'w-bad', type: 'worker', url: 'https://r22.example/worker.js' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(
    sentWorker.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 's-wbad'),
    false,
    'worker whose Runtime.evaluate returned exceptionDetails must NEVER be resumed',
  )
  assert.ok(sentWorker.some(c => c.method === 'Runtime.terminateExecution' && c.sessionId === 's-wbad'))
  assert.ok(sentWorker.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-wbad'))
  disposeWorkerGuard()

  // 3. P2 #2: Native standalone manual user downloads during explicit user takeover (hold.by === 'user') are saved, not cancelled.
  const dlDir = mkdtempSync(join(tmpdir(), 'dsb-r22-dl-'))
  try {
    const { createSession } = await import('../src/host/browser/session.js')
    const trDl = new EventEmitter()
    trDl.closed = false
    trDl.isSessionFresh = () => true
    trDl.forgetSession = () => {}
    trDl.rejectSessionPending = () => {}
    trDl.send = async (method) => {
      if (method === 'Target.attachToTarget') return { sessionId: 's-dl' }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-dl', loaderId: 'L1', url: 'https://r22.example/' }, childFrames: [] } }
      return {}
    }
    const gwDl = new CdpGateway(trDl)
    await gwDl.attachPage('t-dl', { url: 'https://r22.example/' })
    const ctxDl = createCdpContext({ gateway: gwDl, botId: 'r22-dl', ledgerDir: dlDir, downloadDir: dlDir })
    await ctxDl.initializeLedger()
    const pageDl = ctxDl.pages()[0]
    const sessionDl = createSession({
      context: ctxDl,
      page: pageDl,
      botId: 'r22-dl',
      userDataDir: dlDir,
      downloadDir: async () => dlDir,
      getHold: () => ({ by: 'user', reason: 'takeover' }),
    })
    let savedTo = null
    let cancelled = false
    const fakeDl = {
      url: () => 'https://r22.example/invoice.pdf',
      suggestedFilename: () => 'invoice.pdf',
      saveAs: async (dest) => { savedTo = dest },
      cancel: async () => { cancelled = true },
      delete: async () => {},
    }
    pageDl.emit('download', fakeDl)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(cancelled, false, 'download during explicit user takeover must NOT be cancelled')
    assert.ok(typeof savedTo === 'string' && savedTo.endsWith('invoice.pdf'), 'download during explicit user takeover must be saved')
    await sessionDl.close().catch(() => {})
  } finally {
    rmSync(dlDir, { recursive: true, force: true })
  }

  // 4. P1 #1 & P1 #2: launchNativeBrowser drains post-startup stderr (>256KB) without deadlocking,
  // awaits graceful Browser.close exit without premature kill, and escalates to killProcessTree on hung exit.
  if (process.platform !== 'win32') {
    const dir = mkdtempSync(join(tmpdir(), 'dsb-r22-launch-'))
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise(resolve => wss.once('listening', resolve))
    const wsPort = wss.address().port
    let closeTriggerFile = null
    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const msg = JSON.parse(String(raw))
        if (msg.method === 'Target.getTargets') {
          sock.send(JSON.stringify({ id: msg.id, result: { targetInfos: [] } }))
          return
        }
        if (msg.method === 'Browser.close' && closeTriggerFile) {
          writeFileSync(closeTriggerFile, 'close')
        }
        sock.send(JSON.stringify({ id: msg.id, result: {} }))
      })
    })
    try {
      const fakeBin = join(dir, 'fake-chrome.mjs')
      writeFileSync(fakeBin, `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs'
const wsUrl = process.env.R22_WS_URL
const drainedFile = process.env.R22_DRAINED_FILE
const triggerFile = process.env.R22_CLOSE_FILE
const mode = process.env.R22_MODE || 'graceful'
process.stderr.write('DevTools listening on ' + wsUrl + '\\n')
setTimeout(() => {
  const payload = Buffer.alloc(256 * 1024, 0x78)
  process.stderr.write(payload, () => {
    writeFileSync(drainedFile, 'ok')
  })
}, 20)
const poll = setInterval(() => {
  if (mode === 'graceful' && triggerFile && existsSync(triggerFile)) {
    clearInterval(poll)
    setTimeout(() => process.exit(0), 120)
  }
}, 15)
`)
      chmodSync(fakeBin, 0o755)

      // 4a. Graceful close + 256KB stderr drain
      const drainedA = join(dir, 'drained-a')
      closeTriggerFile = join(dir, 'close-a')
      process.env.R22_WS_URL = `ws://127.0.0.1:${wsPort}/devtools/browser/a`
      process.env.R22_DRAINED_FILE = drainedA
      process.env.R22_CLOSE_FILE = closeTriggerFile
      process.env.R22_MODE = 'graceful'
      const launchedA = await launchNativeBrowser({
        executablePath: fakeBin,
        headless: true,
        detectSystemProxy: async () => ({ kind: 'none' }),
      })
      const drainDeadline = Date.now() + 2_000
      while (!existsSync(drainedA) && Date.now() < drainDeadline) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      assert.equal(existsSync(drainedA), true, '256KB post-startup stderr must drain without blocking the pipe')
      await launchedA.close()
      assert.equal(launchedA.child.exitCode, 0, 'graceful close must let Browser.close exit cleanly with code 0')
      assert.equal(launchedA.child.signalCode, null, 'graceful close must not prematurely signal a cleanly exiting Chromium')

      // 4b. Hung child escalates to killProcessTree and waits until process exits before close() resolves
      const drainedB = join(dir, 'drained-b')
      closeTriggerFile = join(dir, 'close-b')
      process.env.R22_WS_URL = `ws://127.0.0.1:${wsPort}/devtools/browser/b`
      process.env.R22_DRAINED_FILE = drainedB
      process.env.R22_CLOSE_FILE = closeTriggerFile
      process.env.R22_MODE = 'hang'
      const launchedB = await launchNativeBrowser({
        executablePath: fakeBin,
        headless: true,
        detectSystemProxy: async () => ({ kind: 'none' }),
      })
      await launchedB.close()
      assert.ok(
        launchedB.child.exitCode !== null || launchedB.child.signalCode !== null,
        'hung child must be terminated and exited before close() resolves',
      )
    } finally {
      delete process.env.R22_WS_URL
      delete process.env.R22_DRAINED_FILE
      delete process.env.R22_CLOSE_FILE
      delete process.env.R22_MODE
      await new Promise(resolve => wss.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('R23 regression: desktop-pane user-takeover saves downloads, iframe Document never hijacks #mainNavState, explicit root sessionId auto-reattaches, pacOnly CSP path-scoping, cross-frame ambiguity, Shift/Digit keys, and pacOnly setAutoAttach fail-closed', async () => {
  // 1. P1 #1: desktop-pane (externalBrowser.isNativeExternal) saves manual user downloads during user takeover (hold.by === 'user').
  const dlDir = mkdtempSync(join(tmpdir(), 'dsb-r23-dl-'))
  try {
    const { createSession } = await import('../src/host/browser/session.js')
    const tr = new EventEmitter()
    tr.closed = false
    tr.isSessionFresh = () => true
    tr.forgetSession = () => {}
    tr.rejectSessionPending = () => {}
    tr.send = async (method) => {
      if (method === 'Target.attachToTarget') return { sessionId: 's-dp' }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-dp', loaderId: 'L1', url: 'https://r23.example/' }, childFrames: [] } }
      return {}
    }
    const gw = new CdpGateway(tr)
    await gw.attachPage('t-dp', { url: 'https://r23.example/' })
    const ctx = createCdpContext({ gateway: gw, botId: 'r23-dp', ledgerDir: dlDir, downloadDir: dlDir })
    await ctx.initializeLedger()
    const page = ctx.pages()[0]
    const session = createSession({
      browser: { isNativeExternal: true, close: async () => {}, on() {}, off() {} },
      context: ctx,
      page,
      botId: 'r23-dp',
      userDataDir: dlDir,
      downloadDir: async () => dlDir,
      getHold: () => ({ by: 'user', reason: 'takeover' }),
    })
    let savedTo = null
    let cancelled = false
    page.emit('download', {
      url: () => 'https://r23.example/receipt.pdf',
      suggestedFilename: () => 'receipt.pdf',
      saveAs: async (dest) => { savedTo = dest },
      cancel: async () => { cancelled = true },
      delete: async () => {},
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(cancelled, false, 'desktop-pane user-takeover download must not be cancelled')
    assert.ok(typeof savedTo === 'string' && savedTo.endsWith('receipt.pdf'), 'desktop-pane user-takeover download must save out of staging dir')
    await session.close().catch(() => {})
  } finally {
    rmSync(dlDir, { recursive: true, force: true })
  }

  // 2. P1 #2: OOPIF/subframe Document request before mainFrameId populated never hijacks #mainNavState,
  // and failed main-frame nav rejects in-flight waitForLoadState once without permanently poisoning the page.
  const trNav = new EventEmitter()
  trNav.closed = false
  trNav.isSessionFresh = () => true
  trNav.forgetSession = () => {}
  trNav.rejectSessionPending = () => {}
  trNav.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-main' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 't-nav', loaderId: 'L1', url: 'https://r23.example/' }, childFrames: [] } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 }
    if (method === 'Runtime.evaluate' && params?.expression === 'document.readyState') {
      return { result: { value: 'complete' } }
    }
    return {}
  }
  const gwNav = new CdpGateway(trNav)
  const navDir = mkdtempSync(join(tmpdir(), 'dsb-r23-nav-'))
  try {
    // Attach without populating mainFrameId (mirrors paused popup attach).
    const recNav = await gwNav.attachPage('t-nav', { url: 'https://r23.example/' })
    recNav.mainFrameId = null
    const ctxNav = createCdpContext({ gateway: gwNav, botId: 'r23-nav', ledgerDir: navDir })
    await ctxNav.initializeLedger()
    const pageNav = ctxNav.pages()[0]
    // OOPIF child session Document request must NOT put main page into 'loading' state:
    trNav.emit('event', {
      method: 'Network.requestWillBeSent',
      sessionId: 's-oopif-child',
      params: { requestId: 'r-oopif', frameId: 'f-oopif', type: 'Document', request: { url: 'https://frame.example/', method: 'GET' } },
    })
    // Same-session child iframe Document request (frameId !== targetId) must NOT put main page into 'loading' state:
    trNav.emit('event', {
      method: 'Network.requestWillBeSent',
      sessionId: 's-main',
      params: { requestId: 'r-sub', frameId: 'f-child-iframe', type: 'Document', request: { url: 'https://r23.example/frame', method: 'GET' } },
    })
    // waitForLoadState settles immediately via document.readyState (not stuck in 'loading' for 5s):
    await pageNav.waitForLoadState('domcontentloaded', { timeout: 500 })

    // Main-frame navigation failure rejects in-flight waitForLoadState ONCE, then subsequent waitForLoadState succeeds:
    trNav.emit('event', {
      method: 'Network.requestWillBeSent',
      sessionId: 's-main',
      params: { requestId: 'r-main-fail', frameId: 't-nav', type: 'Document', request: { url: 'https://blocked.example/', method: 'GET' } },
    })
    const inflightWait = pageNav.waitForLoadState('domcontentloaded', { timeout: 500 })
    trNav.emit('event', {
      method: 'Network.loadingFailed',
      sessionId: 's-main',
      params: { requestId: 'r-main-fail', errorText: 'net::ERR_BLOCKED_BY_CLIENT' },
    })
    await assert.rejects(inflightWait, /ERR_BLOCKED_BY_CLIENT/)
    // Subsequent waitForLoadState on the still-live page must NOT stay permanently failed:
    await pageNav.waitForLoadState('domcontentloaded', { timeout: 500 })
  } finally {
    rmSync(navDir, { recursive: true, force: true })
  }

  // 3. P1 #3: CdpGateway.send() with explicit root sessionId cleans up dead session and auto-reattaches idempotent reads,
  // while normal navigation errors ("Inspected target navigated or closed") never tear down live root sessions.
  assert.equal(isSessionClosedCdpError(new Error('Runtime.evaluate failed: Inspected target navigated or closed')), false)
  assert.equal(isSessionClosedCdpError(new Error('Target t1 closed while CDP command was in flight.')), true)
  let reattachSeq = 0
  const detachedSids = []
  const trReattach = new EventEmitter()
  trReattach.closed = false
  trReattach.isSessionFresh = () => true
  trReattach.forgetSession = () => {}
  trReattach.rejectSessionPending = () => {}
  trReattach.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') return { sessionId: `s-ra-${++reattachSeq}` }
    if (method === 'Target.detachFromTarget') { detachedSids.push(params.sessionId); return {} }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-ra', loaderId: 'L1', url: 'https://r23.example/' }, childFrames: [] } }
    if (method === 'Accessibility.getFullAXTree' && opts?.sessionId === 's-ra-1') {
      throw new Error('Session with given id not found')
    }
    if (method === 'Accessibility.getFullAXTree' && opts?.sessionId === 's-ra-2') {
      return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' } }] }
    }
    return {}
  }
  const gwRa = new CdpGateway(trReattach)
  const recRa = await gwRa.attachPage('t-ra', { url: 'https://r23.example/' })
  const axRes = await gwRa.send('Accessibility.getFullAXTree', {}, { targetId: 't-ra', sessionId: recRa.sessionId })
  assert.equal(axRes.nodes.length, 1, 'explicit root sessionId must auto-reattach and replay idempotent read')
  assert.deepEqual(detachedSids, ['s-ra-1'])
  assert.equal(gwRa.getPageRecord('t-ra')?.sessionId, 's-ra-2')

  // 4. P1 #4: allowWsGuardInCspHeader & handlePacCspResponsePaused preserve strict CSP while allowing only WS_GUARD_PATH.
  const c1 = allowWsGuardInCspHeader("default-src 'self'; connect-src wss://ws.example.com", 'https://app.example.com')
  assert.equal(c1.changed, true)
  assert.equal(c1.value, "default-src 'self'; connect-src wss://ws.example.com https://app.example.com/__dsb_internal_ws_guard__")
  const c2 = allowWsGuardInCspHeader("default-src 'none'", 'https://app.example.com')
  assert.equal(c2.changed, true)
  assert.equal(c2.value, "default-src 'none'; connect-src https://app.example.com/__dsb_internal_ws_guard__")
  const c3 = allowWsGuardInCspHeader("connect-src 'none', default-src 'self'", 'https://app.example.com')
  assert.equal(c3.changed, true)
  assert.equal(c3.value, "connect-src https://app.example.com/__dsb_internal_ws_guard__, default-src 'self'; connect-src 'self' https://app.example.com/__dsb_internal_ws_guard__")
  const fulfillCalls = []
  await handlePacCspResponsePaused({
    send: async (method, params) => {
      if (method === 'Fetch.getResponseBody') return { body: Buffer.from('<h1>ok</h1>').toString('base64'), base64Encoded: true }
      if (method === 'Fetch.fulfillRequest') fulfillCalls.push(params)
      return {}
    },
  }, {
    requestId: 'req-csp',
    request: { url: 'https://app.example.com/page' },
    responseStatusCode: 200,
    responseHeaders: [
      { name: 'Content-Type', value: 'text/html' },
      { name: 'Content-Encoding', value: 'gzip' },
      { name: 'Content-Length', value: '99' },
      { name: 'Transfer-Encoding', value: 'chunked' },
      { name: 'Content-Security-Policy', value: 'connect-src wss://ws.example.com' },
    ],
  })
  assert.equal(fulfillCalls.length, 1)
  const outHeaderNames = fulfillCalls[0].responseHeaders.map(h => h.name.toLowerCase())
  assert.equal(outHeaderNames.includes('content-encoding'), false, 'decompressed fulfillRequest must strip content-encoding')
  assert.equal(outHeaderNames.includes('content-length'), false, 'decompressed fulfillRequest must strip content-length')
  assert.equal(outHeaderNames.includes('transfer-encoding'), false, 'decompressed fulfillRequest must strip transfer-encoding')

  // 5. P2 #1: ElementResolver.resolve() throws AMBIGUOUS_TARGET when a selector matches in multiple frames.
  const trAmb = new EventEmitter()
  trAmb.closed = false
  trAmb.isSessionFresh = () => true
  trAmb.forgetSession = () => {}
  trAmb.rejectSessionPending = () => {}
  trAmb.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-amb' }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'f-main', loaderId: 'Lm', url: 'https://amb.test/', securityOrigin: 'https://amb.test' },
          childFrames: [{ frame: { id: 'f-sub', parentId: 'f-main', loaderId: 'Ls', url: 'https://amb.test/sub', securityOrigin: 'https://amb.test' } }],
        },
      }
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'f-sub' ? 202 : 101 }
    if (method === 'Runtime.evaluate') {
      if (params.returnByValue) return { result: { value: { ok: true } } }
      return { result: { objectId: `obj-${params.contextId}` } }
    }
    if (method === 'DOM.describeNode') return { node: { backendNodeId: params.objectId === 'obj-202' ? 22 : 11 } }
    return {}
  }
  const gwAmb = new CdpGateway(trAmb)
  await gwAmb.attachPage('t-amb', { url: 'https://amb.test/' })
  const ambResolver = new ElementResolver(gwAmb, new PageRefRegistry())
  await assert.rejects(
    () => ambResolver.resolve('t-amb', 'loc=css:#submit'),
    err => err?.code === BROWSER_ERROR_CODES.AMBIGUOUS_TARGET,
    'selector matching both main frame and iframe must throw AMBIGUOUS_TARGET instead of shadowing',
  )

  // 6. P2 #2: ActionDispatcher.pressKey() sends text for Shift+a / Shift+Enter and DigitN code for digits.
  const dispatchedKeys = []
  const trKey = new EventEmitter()
  trKey.closed = false
  trKey.isSessionFresh = () => true
  trKey.forgetSession = () => {}
  trKey.rejectSessionPending = () => {}
  trKey.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-key' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-key', loaderId: 'Lk', url: 'https://key.test/' }, childFrames: [] } }
    if (method === 'Input.dispatchKeyEvent') dispatchedKeys.push(params)
    return {}
  }
  const gwKey = new CdpGateway(trKey)
  await gwKey.attachPage('t-key', { url: 'https://key.test/' })
  const dispatcherKey = new ActionDispatcher(gwKey, new ElementResolver(gwKey, new PageRefRegistry()), new PageRefRegistry())
  await dispatcherKey.pressKey('t-key', 'Shift+a')
  await dispatcherKey.pressKey('t-key', 'Shift+Enter')
  await dispatcherKey.pressKey('t-key', '7')
  assert.equal(dispatchedKeys[0].type, 'keyDown')
  assert.equal(dispatchedKeys[0].key, 'A')
  assert.equal(dispatchedKeys[0].text, 'A')
  assert.equal(dispatchedKeys[0].unmodifiedText, 'a')
  assert.equal(dispatchedKeys[0].modifiers, 8)
  assert.equal(dispatchedKeys[2].type, 'keyDown')
  assert.equal(dispatchedKeys[2].text, '\r')
  assert.equal(dispatchedKeys[2].modifiers, 8)
  assert.equal(dispatchedKeys[4].code, 'Digit7')
  assert.equal(dispatchedKeys[4].text, '7')

  // 7. P2 #3 & P2 #4: pacOnly initialize() fails closed on Target.setAutoAttach error, and failed guard teardown forgets session.
  const forgotten = []
  const rejectedPending = []
  const trAutoFail = new EventEmitter()
  trAutoFail.closed = false
  trAutoFail.isSessionFresh = () => true
  trAutoFail.forgetSession = (sid) => forgotten.push(sid)
  trAutoFail.rejectSessionPending = (sid) => rejectedPending.push(sid)
  trAutoFail.send = async (method) => {
    if (method === 'Target.setAutoAttach') throw new Error('autoAttach unsupported')
    if (method === 'Target.getTargets') return { targetInfos: [] }
    return {}
  }
  const gwAutoFail = new CdpGateway(trAutoFail)
  gwAutoFail.setWorkerGuard(async () => {})
  await assert.rejects(
    () => gwAutoFail.initialize(),
    /autoAttach unsupported/,
    'pacOnly initialize() must fail closed when browser-level Target.setAutoAttach fails',
  )
  // Guard teardown cleans up transport session tracking:
  trAutoFail.send = async () => ({})
  gwAutoFail.setWorkerGuard(async () => { throw new Error('worker guard boom') })
  trAutoFail.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-w-clean',
      targetInfo: { targetId: 'w-clean', type: 'worker', url: 'https://r23.example/w.js' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(forgotten.includes('s-w-clean'), 'failed worker guard teardown must call transport.forgetSession')
  assert.ok(rejectedPending.includes('s-w-clean'), 'failed worker guard teardown must call transport.rejectSessionPending')
})

test('R24 regression: stale page Target.attachedToTarget after targetDestroyed is ignored and allowLoopback=false blocks full 127.0.0.0/8 & expanded ::1', async () => {
  // 1. P2 #4: Out-of-order page Target.attachedToTarget for an already-destroyed target must not register ghost session.
  const sent = []
  let guardCalls = 0
  let attachedEvents = 0
  const tr = new EventEmitter()
  tr.closed = false
  tr.isSessionFresh = () => true
  tr.forgetSession = () => {}
  tr.rejectSessionPending = () => {}
  tr.send = async (method, params, opts) => {
    sent.push({ method, params, sessionId: opts?.sessionId })
    return {}
  }
  const gw = new CdpGateway(tr)
  gw.setNavigationGuard(async () => { guardCalls += 1 })
  gw.on('pageAttached', () => { attachedEvents += 1 })

  tr.emit('event', { method: 'Target.targetDestroyed', params: { targetId: 't-dead-r24' } })
  tr.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-stale-r24',
      targetInfo: { targetId: 't-dead-r24', type: 'page', url: 'https://ghost.example/' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(gw.getPageRecord('t-dead-r24'), null, 'destroyed target must not be re-registered in #pageSessions')
  assert.equal(guardCalls, 0, 'navigation guard must not run for already-destroyed target')
  assert.equal(attachedEvents, 0, 'pageAttached must not emit for already-destroyed target')
  assert.equal(
    sent.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 's-stale-r24'),
    false,
    'already-destroyed target must never be resumed',
  )
  assert.ok(sent.some(c => c.method === 'Target.detachFromTarget' && c.params?.sessionId === 's-stale-r24'))

  // 2. Bonus: allowLoopback=false blocks full 127.0.0.0/8 (e.g. 127.0.0.2) and expanded ::1 synchronously with zero fetch.
  let fetchCalls = 0
  class FakeCloseEvent { constructor(type, init = {}) { this.type = type; this.code = init.code ?? 1000 } }
  class FakeWS { send() {}; close() {}; addEventListener() {}; removeEventListener() {}; dispatchEvent() { return true } }
  const sb = {
    WebSocket: FakeWS,
    CloseEvent: FakeCloseEvent,
    Response: class { async text() { return '' } },
    URL,
    DOMException,
    location: { href: 'https://public.example/', protocol: 'https:', origin: 'https://public.example' },
    fetch: async () => { fetchCalls += 1; return { text: async () => '' } },
    setTimeout,
    encodeURIComponent,
  }
  sb.window = sb
  sb.globalThis = sb
  runInNewContext(createWsGuardInitScript({ allowLoopback: false, guardNonce: 'r24-lb' }), sb)
  const codes = await runInNewContext(`
    Promise.all(['ws://127.0.0.2/ws', 'ws://[0:0:0:0:0:0:0:1]/ws'].map(u => new Promise(resolve => {
      const ws = new WebSocket(u);
      ws.onclose = e => resolve(e.code);
    })));
  `, sb)
  assert.deepEqual([...codes], [1008, 1008])
  assert.equal(fetchCalls, 0, 'loopback literals under allowLoopback=false must block synchronously before fetch')
})

test('R25 regression: attachPage vs setAutoAttach race awaits _guardPromise before resuming, pacOnly page/OOPIF requires Target.setAutoAttach before resume, and persistent QuickJS isolates trailing round microtasks', async () => {
  // 1a. P1 #1: attachPage wins Target.attachToTarget and pauses in #onNavigationGuard; racing
  // Target.attachedToTarget (waitingForDebugger: true) must NOT resume before guard resolves.
  const eventsOk = []
  let releaseGuardOk = null
  const trOk = new EventEmitter()
  trOk.closed = false
  trOk.isSessionFresh = () => true
  trOk.forgetSession = () => {}
  trOk.rejectSessionPending = () => {}
  trOk.send = async (method, params, opts) => {
    eventsOk.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: 's-attach-ok' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-ok', loaderId: 'L1', url: 'https://r25.example/' }, childFrames: [] } }
    return {}
  }
  const gwOk = new CdpGateway(trOk)
  gwOk.setNavigationGuard(async () => {
    eventsOk.push({ method: 'guard:start' })
    await new Promise(resolve => { releaseGuardOk = resolve })
    eventsOk.push({ method: 'guard:done' })
  })
  const attOkP = gwOk.attachPage('t-race-ok', { url: 'https://r25.example/' }, { closeOnGuardFailure: true })
  while (!releaseGuardOk) await new Promise(resolve => setTimeout(resolve, 2))
  // Browser-level Target.attachedToTarget arrives while #onNavigationGuard is still in flight:
  trOk.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-dup-ok',
      targetInfo: { targetId: 't-race-ok', type: 'page', url: 'https://r25.example/' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(
    eventsOk.some(e => e.method === 'Runtime.runIfWaitingForDebugger'),
    false,
    'paused duplicate Target.attachedToTarget must NOT resume target while #onNavigationGuard is in flight',
  )
  releaseGuardOk()
  await attOkP
  await new Promise(resolve => setTimeout(resolve, 15))
  const guardDoneIdx = eventsOk.findIndex(e => e.method === 'guard:done')
  const resumeIdx = eventsOk.findIndex(e => e.method === 'Runtime.runIfWaitingForDebugger' && e.sessionId === 's-dup-ok')
  assert.ok(guardDoneIdx !== -1 && resumeIdx > guardDoneIdx, 'Runtime.runIfWaitingForDebugger must run only AFTER #onNavigationGuard completes')
  assert.ok(eventsOk.some(e => e.method === 'Target.detachFromTarget' && e.params?.sessionId === 's-dup-ok'))

  // 1b. P1 #1: When attachPage's #onNavigationGuard rejects while paused Target.attachedToTarget is waiting,
  // NEITHER path sends Runtime.runIfWaitingForDebugger and BOTH fail-closed with Target.closeTarget + detach.
  const eventsFail = []
  let rejectGuardFail = null
  const trFail = new EventEmitter()
  trFail.closed = false
  trFail.isSessionFresh = () => true
  trFail.forgetSession = () => {}
  trFail.rejectSessionPending = () => {}
  trFail.send = async (method, params, opts) => {
    eventsFail.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: 's-attach-fail' }
    return {}
  }
  const gwFail = new CdpGateway(trFail)
  gwFail.setNavigationGuard(async () => {
    await new Promise((_, reject) => { rejectGuardFail = reject })
  })
  const attFailP = gwFail.attachPage('t-race-fail', { url: 'https://evil.example/' }, { closeOnGuardFailure: true })
  while (!rejectGuardFail) await new Promise(resolve => setTimeout(resolve, 2))
  trFail.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-dup-fail',
      targetInfo: { targetId: 't-race-fail', type: 'page', url: 'https://evil.example/' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  rejectGuardFail(new Error('guard install failed'))
  await assert.rejects(attFailP, /guard install failed/)
  await new Promise(resolve => setTimeout(resolve, 15))
  assert.equal(
    eventsFail.some(e => e.method === 'Runtime.runIfWaitingForDebugger'),
    false,
    'failed #onNavigationGuard must NEVER allow racing Target.attachedToTarget to resume paused target',
  )
  assert.ok(eventsFail.some(e => e.method === 'Target.closeTarget' && e.params?.targetId === 't-race-fail'))
  assert.ok(eventsFail.some(e => e.method === 'Target.detachFromTarget' && e.params?.sessionId === 's-attach-fail'))
  assert.ok(eventsFail.some(e => e.method === 'Target.detachFromTarget' && e.params?.sessionId === 's-dup-fail'))
  assert.equal(gwFail.getPageRecord('t-race-fail'), null)
  // Late Target.attachedToTarget arriving after guard failure & Target.closeTarget must also never resume or re-register:
  trFail.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-late-fail',
      targetInfo: { targetId: 't-race-fail', type: 'page', url: 'https://evil.example/' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(eventsFail.some(e => e.method === 'Runtime.runIfWaitingForDebugger'), false)
  assert.ok(eventsFail.some(e => e.method === 'Target.detachFromTarget' && e.params?.sessionId === 's-late-fail'))
  assert.equal(gwFail.getPageRecord('t-race-fail'), null)

  // 2. P2 #1: In pacOnly mode (#onWorkerGuard set), paused page & OOPIF fail closed if child Target.setAutoAttach fails.
  const eventsAuto = []
  const trAuto = new EventEmitter()
  trAuto.closed = false
  trAuto.isSessionFresh = () => true
  trAuto.forgetSession = () => {}
  trAuto.rejectSessionPending = () => {}
  trAuto.send = async (method, params, opts) => {
    eventsAuto.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: 's-root-auto' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-ra', loaderId: 'L1', url: 'https://r25.example/' }, childFrames: [] } }
    if (method === 'Target.setAutoAttach' && (opts?.sessionId === 's-pac-page' || opts?.sessionId === 's-pac-oopif')) {
      throw new Error('child setAutoAttach failed')
    }
    return {}
  }
  const gwAuto = new CdpGateway(trAuto)
  await gwAuto.attachPage('t-root-auto', { url: 'https://r25.example/' })
  gwAuto.setWorkerGuard(async () => {})
  gwAuto.setNavigationGuard(async () => {})
  trAuto.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-pac-page',
      targetInfo: { targetId: 't-pac-page', type: 'page', url: 'https://r25.example/pop' },
      waitingForDebugger: true,
    },
  })
  trAuto.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-root-auto',
    params: {
      sessionId: 's-pac-oopif',
      targetInfo: { targetId: 'f-pac-oopif', type: 'iframe', url: 'https://frame.example/' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(
    eventsAuto.some(e => e.method === 'Runtime.runIfWaitingForDebugger' && (e.sessionId === 's-pac-page' || e.sessionId === 's-pac-oopif')),
    false,
    'pacOnly page/OOPIF whose Target.setAutoAttach fails must NEVER be resumed',
  )
  assert.ok(eventsAuto.some(e => e.method === 'Target.closeTarget' && e.params?.targetId === 't-pac-page'))
  assert.ok(eventsAuto.some(e => e.method === 'Runtime.terminateExecution' && e.sessionId === 's-pac-oopif'))

  // 3. P1 #2: Trailing microtasks from Round 1 in a persistent QuickJS session must NOT invoke Round 2 helpers.
  const pool = createScriptSessionPool()
  const round1Calls = []
  const round2Calls = []
  try {
    const r1 = await runIsolatedScript(
      `
      state.stashedClick = click
      Promise.resolve()
        .then(() => Promise.resolve())
        .then(() => Promise.resolve())
        .then(() => click('stale-r1'))
      setTimeout(() => click('stale-timer-r1'), 0)
      return 'r1-fast'
      `,
      { click: async (arg) => { round1Calls.push(arg); return 'ok1' } },
      { session: 'r25-microtask-iso', sessionPool: pool, timeout: 10_000 },
    )
    assert.equal(r1, 'r1-fast')
    const r2 = await runIsolatedScript(
      `
      state.stashedClick('stale-stashed-r1')
      const out = await click('fresh-r2')
      return out
      `,
      { click: async (arg) => { round2Calls.push(arg); return `clicked:${arg}` } },
      { session: 'r25-microtask-iso', sessionPool: pool, timeout: 10_000 },
    )
    assert.equal(r2, 'clicked:fresh-r2')
    assert.deepEqual(round2Calls, ['fresh-r2'], 'Round 1 leftover microtasks/timers must NEVER invoke Round 2 helpers')
    assert.deepEqual(round1Calls, [], 'Round 1 trailing microtasks must stay suppressed after round settlement')
  } finally {
    pool.dispose()
  }
})

test('R26 regression: pre-existing JS dialog throws DIALOG_OPEN across actions, detached OOPIF prunes nested frames/refs without rebinding to main frame, pacOnly worker fails closed on setAutoAttach error, and LRU eviction reports rebuilt notice', async () => {
  // 1. P1 #1: ActionDispatcher fails fast with DSB_BROWSER_DIALOG_OPEN when a dialog is already open
  // (never silently returns ok/undefined), while still allowing an in-flight action that OPENS a dialog to return cleanly.
  const sentDlg = []
  const trDlg = new EventEmitter()
  trDlg.closed = false
  trDlg.isSessionFresh = () => true
  trDlg.forgetSession = () => {}
  trDlg.rejectSessionPending = () => {}
  trDlg.send = async (method, params, opts) => {
    sentDlg.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.attachToTarget') return { sessionId: 's-dlg' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-dlg', loaderId: 'L1', url: 'https://r26.example/' }, childFrames: [] } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 77 }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-1' } }
    if (method === 'Runtime.callFunctionOn') return { result: { value: { ok: true, x: 10, y: 10 } } }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
      // Simulate a synchronous alert() triggered while mousePressed is in flight.
      trDlg.emit('event', {
        sessionId: 's-dlg',
        method: 'Page.javascriptDialogOpening',
        params: { type: 'alert', message: 'Triggered by click', url: 'https://r26.example/' },
      })
      return new Promise(() => {})
    }
    return {}
  }
  const gwDlg = new CdpGateway(trDlg)
  await gwDlg.attachPage('t-dlg', { url: 'https://r26.example/' })
  const regDlg = new PageRefRegistry()
  const [dlgRef] = regDlg.merge('t-dlg', [{
    backendNodeId: 42,
    frameId: 'f-dlg',
    sessionId: 's-dlg',
    documentId: 'doc-dlg',
    frameProvenance: 'main',
    role: 'textbox',
    name: 'secret',
  }])
  const resDlg = new ElementResolver(gwDlg, regDlg)
  const actDlg = new ActionDispatcher(gwDlg, resDlg)
  const resolvedDlg = await resDlg.resolve('t-dlg', dlgRef.canonical)

  // Clicking a button that opens a dialog mid-action returns without hanging:
  await actDlg.click('t-dlg', resolvedDlg)
  assert.ok(gwDlg.getOpenDialog('t-dlg'), 'dialog must now be recorded open')

  // Subsequent actions while the dialog is ALREADY open MUST fail fast with DIALOG_OPEN:
  for (const [label, fn] of [
    ['fill', () => actDlg.fill('t-dlg', resolvedDlg, 'hello')],
    ['blindFill', () => actDlg.blindFill('t-dlg', resolvedDlg, 'super-secret')],
    ['select', () => actDlg.select('t-dlg', resolvedDlg, ['opt1'])],
    ['pressKey', () => actDlg.pressKey('t-dlg', 'Enter')],
    ['pressKeyOnNode', () => actDlg.pressKeyOnNode('t-dlg', resolvedDlg, 'Enter')],
    ['upload', () => actDlg.upload('t-dlg', resolvedDlg, ['/tmp/a.txt'])],
  ]) {
    await assert.rejects(
      fn,
      err => err?.code === BROWSER_ERROR_CODES.DIALOG_OPEN,
      `${label} must throw DSB_BROWSER_DIALOG_OPEN when a dialog is already open`,
    )
  }

  // 2. P1 #2: Detaching an OOPIF prunes nested same-origin frames from record.frames, invalidates
  // refs via childSessionDetached, and ElementResolver never rebinds a dead child session onto root.
  const trOop = new EventEmitter()
  trOop.closed = false
  trOop.isSessionFresh = () => true
  trOop.forgetSession = () => {}
  trOop.rejectSessionPending = () => {}
  trOop.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-main-r26' }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'f-main-r26', loaderId: 'L1', url: 'https://parent.example/' },
          childFrames: [],
        },
      }
    }
    return {}
  }
  const gwOop = new CdpGateway(trOop)
  const ctxOop = createCdpContext({ gateway: gwOop })
  await gwOop.attachPage('t-oop-r26', { url: 'https://parent.example/' })
  trOop.emit('event', {
    sessionId: 's-main-r26',
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-oopif-r26',
      targetInfo: { targetId: 'f-oopif-r26', type: 'iframe', url: 'https://cross.example/' },
      waitingForDebugger: false,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  // Nested same-origin subframe inside the OOPIF:
  trOop.emit('event', {
    sessionId: 's-oopif-r26',
    method: 'Page.frameNavigated',
    params: {
      frame: { id: 'f-nested-sub', parentId: 'f-oopif-r26', loaderId: 'L2', url: 'https://cross.example/inner' },
    },
  })
  const recOop = gwOop.getPageRecord('t-oop-r26')
  assert.ok(recOop.frames.has('f-nested-sub'), 'nested subframe should be recorded under record.frames')

  const [subRef] = ctxOop.refRegistry.merge('t-oop-r26', [{
    backendNodeId: 999,
    frameId: 'f-nested-sub',
    sessionId: 's-oopif-r26',
    documentId: 'doc-sub',
    frameProvenance: 'same-origin',
    role: 'button',
    name: 'Upload in cross-origin subframe',
  }])

  // Detach the OOPIF child session:
  trOop.emit('event', {
    sessionId: 's-main-r26',
    method: 'Target.detachedFromTarget',
    params: { sessionId: 's-oopif-r26' },
  })
  assert.equal(recOop.frames.has('f-nested-sub'), false, 'detached OOPIF must prune its nested subframes from record.frames')
  await assert.rejects(
    () => ctxOop.resolver.resolve('t-oop-r26', subRef.canonical),
    err => err?.code === BROWSER_ERROR_CODES.STALE_REF,
    'detached OOPIF nested subframe ref must throw STALE_REF instead of rebinding to main-frame session',
  )
  // Defense in depth: even if a fresh registry holds a ref whose frameInfo points at a dead child session,
  // ElementResolver must still throw STALE_REF and never fall back to record.sessionId.
  const isolatedReg = new PageRefRegistry()
  const [staleChildRef] = isolatedReg.merge('t-oop-r26', [{
    backendNodeId: 888,
    frameId: 'f-ghost-sub',
    sessionId: 's-dead-child',
    documentId: 'doc-ghost',
    frameProvenance: 'same-origin',
    role: 'button',
    name: 'Ghost',
  }])
  recOop.frames.set('f-ghost-sub', { frameId: 'f-ghost-sub', sessionId: 's-dead-child', provenance: 'same-origin' })
  const isolatedRes = new ElementResolver(gwOop, isolatedReg)
  await assert.rejects(
    () => isolatedRes.resolve('t-oop-r26', staleChildRef.canonical),
    err => err?.code === BROWSER_ERROR_CODES.STALE_REF,
    'ElementResolver must never rebind a detached child-session ref onto record.sessionId',
  )

  // 3. P2 #1: pacOnly dedicated worker fails closed when nested Target.setAutoAttach fails,
  // whereas service_worker tolerates explicit unsupported-method error while still running guard.
  const sentW = []
  const trW = new EventEmitter()
  trW.closed = false
  trW.isSessionFresh = () => true
  trW.forgetSession = () => {}
  trW.rejectSessionPending = () => {}
  trW.send = async (method, params, opts) => {
    sentW.push({ method, params, sessionId: opts?.sessionId })
    if (method === 'Target.setAutoAttach' && opts?.sessionId === 's-ded-fail') {
      throw new Error('nested setAutoAttach timed out')
    }
    if (method === 'Target.setAutoAttach' && opts?.sessionId === 's-sw-unsup') {
      const err = new Error("'Target.setAutoAttach' wasn't found")
      err.cdpMessage = "'Target.setAutoAttach' wasn't found"
      throw err
    }
    return {}
  }
  const gwW = new CdpGateway(trW)
  gwW.setWorkerGuard(async () => {})
  trW.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-ded-fail',
      targetInfo: { targetId: 'w-ded', type: 'worker', url: 'https://r26.example/w.js' },
      waitingForDebugger: true,
    },
  })
  trW.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-sw-unsup',
      targetInfo: { targetId: 'w-sw', type: 'service_worker', url: 'https://r26.example/sw.js' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(
    sentW.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 's-ded-fail'),
    false,
    'pacOnly dedicated worker must NOT resume when nested Target.setAutoAttach fails',
  )
  assert.ok(sentW.some(c => c.method === 'Runtime.terminateExecution' && c.sessionId === 's-ded-fail'))
  assert.ok(
    sentW.some(c => c.method === 'Runtime.runIfWaitingForDebugger' && c.sessionId === 's-sw-unsup'),
    'service_worker with explicit unsupported-method error still resumes once worker guard succeeds',
  )

  // 4. P2 #3: LRU eviction of a persistent QuickJS session records rebuiltNotice for next reuse.
  const lruPool = createScriptSessionPool({ maxSessions: 1, idleTimeoutMs: 60_000 })
  try {
    const a1 = await runIsolatedScript('state.v = 42; return String(state.v)', {}, { session: 's1', sessionPool: lruPool, timeout: 10_000 })
    assert.equal(a1, '42')
    const b1 = await runIsolatedScript('return "s2-ok"', {}, { session: 's2', sessionPool: lruPool, timeout: 10_000 })
    assert.equal(b1, 's2-ok')
    const a2 = await runIsolatedScript('return String(state.v ?? "empty")', {}, { session: 's1', sessionPool: lruPool, timeout: 10_000 })
    assert.match(String(a2), /rebuilt/i, 'LRU-evicted persistent session must report rebuilt notice when reused')
    assert.match(String(a2), /empty/)
  } finally {
    lruPool.dispose()
  }
})

test('R27 regression: navigate settles when pre-commit loader aborts for superseding navigation, GuardedWebSocket enforces origin/credential policy on loopback, COMPOSED_INTERACTION_CHECK_FN rejects inert ancestors, and refreshFrameTree preserves attached OOPIF sessions & nested frames', async () => {
  // 1. P2 #1: ActionDispatcher.navigate() adopts superseding main-frame loaderId when expectedLoaderId aborts pre-commit.
  const trNav = new EventEmitter()
  trNav.closed = false
  trNav.isSessionFresh = () => true
  trNav.forgetSession = () => {}
  trNav.rejectSessionPending = () => {}
  trNav.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-nav-r27' }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-nav-r27', loaderId: 'L2', url: 'https://r27.example/final' }, childFrames: [] } }
    }
    if (method === 'Page.navigate') {
      setTimeout(() => {
        trNav.emit('event', {
          sessionId: 's-nav-r27',
          method: 'Network.loadingFailed',
          params: { loaderId: 'L1', type: 'Document', errorText: 'net::ERR_ABORTED' },
        })
        trNav.emit('event', {
          sessionId: 's-nav-r27',
          method: 'Page.frameNavigated',
          params: { frame: { id: 'f-nav-r27', loaderId: 'L2', url: 'https://r27.example/final' } },
        })
        trNav.emit('event', {
          sessionId: 's-nav-r27',
          method: 'Page.domContentEventFired',
          params: {},
        })
      }, 10)
      return { frameId: 'f-nav-r27', loaderId: 'L1' }
    }
    return {}
  }
  const gwNav = new CdpGateway(trNav)
  await gwNav.attachPage('t-nav-r27', { url: 'about:blank' })
  const actNav = new ActionDispatcher(gwNav, new ElementResolver(gwNav, new PageRefRegistry()))
  await actNav.navigate('t-nav-r27', 'https://r27.example/start', { timeoutMs: 2_000 })

  // 2. P2 #2: GuardedWebSocket flows loopback through unified origin & credential checks.
  let nativeWsOpened = 0
  class FakeCloseEvent { constructor(type, init = {}) { this.type = type; this.code = init.code ?? 1000 } }
  class FakeWS {
    constructor(url) { this.url = url; nativeWsOpened += 1 }
    send() {}; close() {}; addEventListener() {}; removeEventListener() {}; dispatchEvent() { return true }
  }
  const makeSb = (loc) => {
    const sb = {
      WebSocket: FakeWS,
      CloseEvent: FakeCloseEvent,
      Response: class { async text() { return '' } },
      URL,
      DOMException,
      location: loc,
      fetch: async () => ({ text: async () => '' }),
      setTimeout,
      encodeURIComponent,
    }
    sb.window = sb
    sb.globalThis = sb
    runInNewContext(createWsGuardInitScript({ allowLoopback: true, guardNonce: 'r27-ws' }), sb)
    return sb
  }
  // 2a. Non-http(s) origin (about:blank) must block loopback WS:
  const sbBlank = makeSb({ href: 'about:blank', protocol: 'about:', origin: 'null' })
  const blankCode = await runInNewContext(`new Promise(r => { const w = new WebSocket('ws://127.0.0.1:8080/ws'); w.onclose = e => r(e.code); })`, sbBlank)
  assert.equal(blankCode, 1008, 'about:blank origin must fail closed even for loopback WS when allowLoopback=true')
  // 2b. Credential-bearing loopback WS must block even on http origin:
  const sbHttp = makeSb({ href: 'http://127.0.0.1:8080/', protocol: 'http:', origin: 'http://127.0.0.1:8080' })
  const credCode = await runInNewContext(`new Promise(r => { const w = new WebSocket('ws://user:pass@127.0.0.1:8080/ws'); w.onclose = e => r(e.code); })`, sbHttp)
  assert.equal(credCode, 1008, 'credential-bearing loopback WS URL must fail closed')
  assert.equal(nativeWsOpened, 0, 'blocked WS must never instantiate native WebSocket')
  // 2c. Clean http loopback literal WS succeeds asynchronously via unified policy path:
  await runInNewContext(`new Promise(r => { new WebSocket('ws://127.0.0.1:8080/ws'); setTimeout(r, 10); })`, sbHttp)
  assert.equal(nativeWsOpened, 1, 'clean literal loopback WS on http origin must open via unified runWsGuardPreflight')

  // 3. P2 #3: COMPOSED_INTERACTION_CHECK_FN rejects elements inside an inert ancestor with disabled/inert.
  let capturedCheckFn = null
  const trInert = new EventEmitter()
  trInert.closed = false
  trInert.isSessionFresh = () => true
  trInert.forgetSession = () => {}
  trInert.rejectSessionPending = () => {}
  trInert.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-inert' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-inert', loaderId: 'L1', url: 'https://r27.example/' }, childFrames: [] } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-inert' } }
    if (method === 'Runtime.callFunctionOn') {
      capturedCheckFn = params.functionDeclaration
      const inertAncestor = { nodeType: 1, tagName: 'DIV', inert: true, hasAttribute: a => a === 'inert', getAttribute: () => null, parentElement: null }
      const btn = { nodeType: 1, tagName: 'BUTTON', isConnected: true, matches: () => false, getAttribute: () => null, parentElement: inertAncestor }
      const fn = new Function(`return (${capturedCheckFn})`)()
      return { result: { value: fn.call(btn, true) } }
    }
    return {}
  }
  const gwInert = new CdpGateway(trInert)
  await gwInert.attachPage('t-inert', { url: 'https://r27.example/' })
  const resInert = new ElementResolver(gwInert, new PageRefRegistry())
  await assert.rejects(
    () => resInert.computeActionPoint({ targetId: 't-inert', sessionId: 's-inert', frameId: 'f-inert', backendNodeId: 7, ref: 'e1' }),
    err => err?.code === BROWSER_ERROR_CODES.ELEMENT_DISABLED && /inert/.test(err.message),
    'computeActionPoint must fail fast with ELEMENT_DISABLED for inert ancestors',
  )

  // 4. P2 #4: refreshFrameTree() preserves attached OOPIF childSessionId and nested OOPIF subframes.
  const trTree = new EventEmitter()
  trTree.closed = false
  trTree.isSessionFresh = () => true
  trTree.forgetSession = () => {}
  trTree.rejectSessionPending = () => {}
  trTree.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-root-tree' }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'f-root-tree', loaderId: 'L1', url: 'https://parent.example/', securityOrigin: 'https://parent.example' },
          childFrames: [
            { frame: { id: 'f-oopif-tree', parentId: 'f-root-tree', loaderId: 'L2', url: 'https://cross.example/', securityOrigin: 'https://cross.example' }, childFrames: [] },
          ],
        },
      }
    }
    return {}
  }
  const gwTree = new CdpGateway(trTree)
  await gwTree.attachPage('t-tree', { url: 'https://parent.example/' })
  trTree.emit('event', {
    sessionId: 's-root-tree',
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-oopif-tree',
      targetInfo: { targetId: 'f-oopif-tree', type: 'iframe', url: 'https://cross.example/' },
      waitingForDebugger: false,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  trTree.emit('event', {
    sessionId: 's-oopif-tree',
    method: 'Page.frameNavigated',
    params: { frame: { id: 'f-oopif-nested', parentId: 'f-oopif-tree', loaderId: 'L3', url: 'https://cross.example/sub' } },
  })
  await gwTree.refreshFrameTree('t-tree')
  const recTree = gwTree.getPageRecord('t-tree')
  assert.equal(recTree.frames.get('f-oopif-tree')?.sessionId, 's-oopif-tree', 'refreshFrameTree must keep attached OOPIF childSessionId')
  assert.equal(recTree.frames.get('f-oopif-tree')?.provenance, 'oopif')
  assert.equal(recTree.frames.get('f-oopif-nested')?.sessionId, 's-oopif-tree', 'refreshFrameTree must preserve nested subframes owned by attached OOPIFs')
})

test('R28 regression: bot-initiated handoff cancels unsolicited downloads, navigate handles Chromium canceled:true net::ERR_ABORTED (both superseding nav and fail-fast), Page.frameDetached(swap) preserves OOPIF frames/refs, and concurrent idle attachPage probes never tear down fresh session', async () => {
  // 1. P1 #1: Bot-initiated browser_handoff (hold.by === 'bot') must cancel unsolicited downloads (never bypass approval).
  const dlDir = mkdtempSync(join(tmpdir(), 'dsb-r28-dl-'))
  try {
    const { createSession } = await import('../src/host/browser/session.js')
    const trDl = new EventEmitter()
    trDl.closed = false
    trDl.isSessionFresh = () => true
    trDl.forgetSession = () => {}
    trDl.rejectSessionPending = () => {}
    trDl.send = async (method) => {
      if (method === 'Target.attachToTarget') return { sessionId: 's-dl-r28' }
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-dl-r28', loaderId: 'L1', url: 'https://untrusted.example/' }, childFrames: [] } }
      return {}
    }
    const gwDl = new CdpGateway(trDl)
    await gwDl.attachPage('t-dl-r28', { url: 'https://untrusted.example/' })
    const ctxDl = createCdpContext({ gateway: gwDl, botId: 'r28-dl', ledgerDir: dlDir, downloadDir: dlDir })
    await ctxDl.initializeLedger()
    const pageDl = ctxDl.pages()[0]
    const sessionDl = createSession({
      browser: { isNativeExternal: true, close: async () => {}, on() {}, off() {} },
      context: ctxDl,
      page: pageDl,
      botId: 'r28-dl',
      userDataDir: dlDir,
      downloadDir: async () => dlDir,
      getHold: () => ({ by: 'bot', reason: 'login' }),
    })
    let savedTo = null
    let cancelled = false
    pageDl.emit('download', {
      url: () => 'https://untrusted.example/payload.sh',
      suggestedFilename: () => 'payload.sh',
      saveAs: async (dest) => { savedTo = dest },
      cancel: async () => { cancelled = true },
      delete: async () => {},
    })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(cancelled, true, 'unsolicited download during hold.by === "bot" must be cancelled')
    assert.equal(savedTo, null, 'unsolicited download during hold.by === "bot" must NEVER be written to Bot workspace')
    await sessionDl.close().catch(() => {})
  } finally {
    rmSync(dlDir, { recursive: true, force: true })
  }

  // 2. P1 #2: Real Chromium Network.loadingFailed({ errorText: 'net::ERR_ABORTED', canceled: true })
  // (a) adopts superseding navigation L2 without hanging, and (b) fails fast when aborted with no download/redirect.
  let navScenario = 'supersede'
  const trNav = new EventEmitter()
  trNav.closed = false
  trNav.isSessionFresh = () => true
  trNav.forgetSession = () => {}
  trNav.rejectSessionPending = () => {}
  trNav.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-nav-r28' }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-nav-r28', loaderId: 'L2', url: 'https://r28.example/final' }, childFrames: [] } }
    }
    if (method === 'Page.navigate') {
      if (navScenario === 'supersede') {
        setTimeout(() => {
          trNav.emit('event', {
            sessionId: 's-nav-r28',
            method: 'Network.loadingFailed',
            params: { loaderId: 'L1', type: 'Document', errorText: 'net::ERR_ABORTED', canceled: true },
          })
          trNav.emit('event', {
            sessionId: 's-nav-r28',
            method: 'Page.frameNavigated',
            params: { frame: { id: 'f-nav-r28', loaderId: 'L2', url: 'https://r28.example/final' } },
          })
          trNav.emit('event', {
            sessionId: 's-nav-r28',
            method: 'Page.domContentEventFired',
            params: {},
          })
        }, 10)
        return { frameId: 'f-nav-r28', loaderId: 'L1' }
      }
      setTimeout(() => {
        trNav.emit('event', {
          sessionId: 's-nav-r28',
          method: 'Network.loadingFailed',
          params: { loaderId: 'L3', type: 'Document', errorText: 'net::ERR_ABORTED', canceled: true },
        })
      }, 10)
      return { frameId: 'f-nav-r28', loaderId: 'L3' }
    }
    return {}
  }
  const gwNav = new CdpGateway(trNav)
  await gwNav.attachPage('t-nav-r28', { url: 'about:blank' })
  const actNav = new ActionDispatcher(gwNav, new ElementResolver(gwNav, new PageRefRegistry()))
  await actNav.navigate('t-nav-r28', 'https://r28.example/start', { timeoutMs: 3_000 })
  navScenario = 'abort-only'
  const t0 = Date.now()
  await assert.rejects(
    () => actNav.navigate('t-nav-r28', 'https://r28.example/stopped', { timeoutMs: 5_000 }),
    /ERR_ABORTED/,
    'pure aborted navigation with canceled:true must fail fast after download grace instead of timing out',
  )
  assert.ok(Date.now() - t0 < 2_500, 'aborted navigation must not stall until timeoutMs')

  // 3. P2 #1: Page.frameDetached with reason === 'swap' (or from parent while OOPIF live) preserves OOPIF frame & refs.
  const trSwap = new EventEmitter()
  trSwap.closed = false
  trSwap.isSessionFresh = () => true
  trSwap.forgetSession = () => {}
  trSwap.rejectSessionPending = () => {}
  trSwap.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-swap-root' }
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'f-swap-root', loaderId: 'L1', url: 'https://parent.example/' },
          childFrames: [{ frame: { id: 'f-swap-oop', parentId: 'f-swap-root', loaderId: 'L2', url: 'https://cross.example/' }, childFrames: [] }],
        },
      }
    }
    return {}
  }
  const gwSwap = new CdpGateway(trSwap)
  const ctxSwap = createCdpContext({ gateway: gwSwap })
  await gwSwap.attachPage('t-swap', { url: 'https://parent.example/' })
  trSwap.emit('event', {
    sessionId: 's-swap-root',
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-swap-oop',
      targetInfo: { targetId: 'f-swap-oop', type: 'iframe', url: 'https://cross.example/' },
      waitingForDebugger: false,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 15))
  const [oopRef] = ctxSwap.refRegistry.merge('t-swap', [{
    backendNodeId: 77,
    frameId: 'f-swap-oop',
    sessionId: 's-swap-oop',
    documentId: 'doc-swap',
    frameProvenance: 'oopif',
    role: 'button',
    name: 'Pay',
  }])
  trSwap.emit('event', {
    sessionId: 's-swap-root',
    method: 'Page.frameDetached',
    params: { frameId: 'f-swap-oop', reason: 'swap' },
  })
  assert.ok(gwSwap.getPageRecord('t-swap').frames.has('f-swap-oop'), 'reason=swap must NOT evict live OOPIF from record.frames')
  const resolvedSwap = await ctxSwap.resolver.resolve('t-swap', oopRef.canonical)
  assert.equal(resolvedSwap.sessionId, 's-swap-oop', 'reason=swap must NOT tombstone live OOPIF refs')

  // 4. P2 #2: Concurrent attachPage() idle probes on dead S1 coalesce onto S2 without tearing down S2.
  let attachCount = 0
  let releaseProbeB = null
  let probeIdx = 0
  const detachedSids = []
  const trIdle = new EventEmitter()
  trIdle.closed = false
  let fresh = true
  trIdle.isSessionFresh = () => fresh
  trIdle.forgetSession = () => {}
  trIdle.rejectSessionPending = () => {}
  trIdle.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      attachCount += 1
      return { sessionId: `s-idle-${attachCount}` }
    }
    if (method === 'Target.detachFromTarget') {
      detachedSids.push(params?.sessionId)
      return {}
    }
    if (method === 'Page.getFrameTree') {
      if (opts?.sessionId === 's-idle-1' && !fresh) {
        probeIdx += 1
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        if (probeIdx === 2) {
          await new Promise(resolve => { releaseProbeB = resolve })
        }
        throw err
      }
      return { frameTree: { frame: { id: 'f-idle', loaderId: 'L1', url: 'https://r28.example/' }, childFrames: [] } }
    }
    return {}
  }
  const gwIdle = new CdpGateway(trIdle)
  await gwIdle.attachPage('t-idle', { url: 'https://r28.example/' })
  fresh = false
  const pA = gwIdle.attachPage('t-idle', { url: 'https://r28.example/' })
  const pB = gwIdle.attachPage('t-idle', { url: 'https://r28.example/' })
  const recA = await pA
  assert.equal(recA.sessionId, 's-idle-2', 'Caller A must reattach S2')
  // Wait until Caller B's stale probe is poised to reject, then release it:
  while (!releaseProbeB) await new Promise(resolve => setTimeout(resolve, 2))
  fresh = true
  releaseProbeB()
  const recB = await pB
  assert.equal(recB.sessionId, 's-idle-2', 'Caller B must coalesce onto Caller A live S2 instead of reattaching')
  assert.equal(attachCount, 2, 'must not trigger duplicate Target.attachToTarget after S2 is already live')
  assert.equal(detachedSids.includes('s-idle-2'), false, 'Caller B stale probe failure must NEVER detach live S2')
  assert.equal(gwIdle.getPageRecord('t-idle')?.sessionId, 's-idle-2')
})

test('R29 regression: ensureIsolatedWorld returns live sessionId after Page.createIsolatedWorld auto-reattaches, and CdpPage.opener respects canAccessOpener=false while preserving pendingPopup openerId', async () => {
  // 1. P2 #1: When Page.createIsolatedWorld triggers transparent root auto-reattach (S1 -> S2),
  // ensureIsolatedWorld must cache & return S2 so evaluateInIsolatedWorld succeeds on first attempt.
  let attachSeq = 0
  const evalSessions = []
  const trIso = new EventEmitter()
  trIso.closed = false
  trIso.isSessionFresh = () => true
  trIso.forgetSession = () => {}
  trIso.rejectSessionPending = () => {}
  trIso.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      attachSeq += 1
      return { sessionId: `s-iso-${attachSeq}` }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-iso', loaderId: 'L1', url: 'https://r29.example/' }, childFrames: [] } }
    }
    if (method === 'Page.createIsolatedWorld') {
      if (opts?.sessionId === 's-iso-1') {
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        throw err
      }
      return { executionContextId: 505 }
    }
    if (method === 'Runtime.evaluate') {
      evalSessions.push(opts?.sessionId)
      if (opts?.sessionId !== 's-iso-2') throw new Error(`wrong dead session ${opts?.sessionId}`)
      return { result: { value: 'iso-ok' } }
    }
    return {}
  }
  const gwIso = new CdpGateway(trIso)
  await gwIso.attachPage('t-iso', { url: 'https://r29.example/' })
  const out = await gwIso.evaluateInIsolatedWorld('t-iso', '1 + 1')
  assert.equal(out, 'iso-ok', 'evaluateInIsolatedWorld must use live reattached session S2')
  assert.deepEqual(evalSessions, ['s-iso-2'], 'Runtime.evaluate must NOT be sent on dead session S1')

  // 2. P1 #2: noopener popup with openerId + canAccessOpener=false is held pending until commit,
  // emits popup on opener, and returns null from page.opener().
  const trOp = new EventEmitter()
  trOp.closed = false
  trOp.isSessionFresh = () => true
  trOp.forgetSession = () => {}
  trOp.rejectSessionPending = () => {}
  trOp.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-op-main' }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-op-main', loaderId: 'L1', url: 'https://r29.example/' }, childFrames: [] } }
    return {}
  }
  const gwOp = new CdpGateway(trOp)
  await gwOp.attachPage('t-op-main', { url: 'https://r29.example/' })
  const ctxOp = createCdpContext({ gateway: gwOp })
  const mainPage = ctxOp.pageByTargetId('t-op-main') ?? ctxOp.pages()[0]
  assert.ok(mainPage, 'main page should be registered in CdpContext')
  const popupsOnMain = []
  mainPage.on('popup', p => popupsOnMain.push(p))
  const pendingSeen = []
  ctxOp.on('pendingPopup', p => pendingSeen.push(p))
  trOp.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-op-pop',
      targetInfo: {
        targetId: 't-op-pop',
        type: 'page',
        url: '',
        pendingUrl: 'https://r29.example/slow-post',
        openerId: 't-op-main',
        canAccessOpener: false,
      },
      waitingForDebugger: false,
    },
  })
  assert.equal(pendingSeen.length, 1, 'uncommitted noopener popup must be held in pendingPopups')
  assert.equal(ctxOp.pages().some(p => p.targetId === 't-op-pop'), false, 'uncommitted popup must not surface before commit')
  // Commit navigation:
  trOp.emit('event', {
    method: 'Target.targetInfoChanged',
    params: {
      targetInfo: {
        targetId: 't-op-pop',
        type: 'page',
        url: 'https://r29.example/committed',
        openerId: 't-op-main',
        canAccessOpener: false,
      },
    },
  })
  const popPage = ctxOp.pageByTargetId('t-op-pop')
  assert.ok(popPage, 'committed noopener popup should surface')
  assert.equal(popupsOnMain.length, 1, 'opener page must still emit popup event for write-safety observation')
  assert.equal(await popPage.opener(), null, 'noopener popup page.opener() must return null when canAccessOpener === false')
})

test('R30 regression: CdpGateway.send() auto-reattaches root session even when Target.detachedFromTarget evicts record before send() begins', async () => {
  let attachSeq = 0
  let detachedDuringFrameTree = false
  const tr = new EventEmitter()
  tr.closed = false
  tr.isSessionFresh = () => true
  tr.forgetSession = () => {}
  tr.rejectSessionPending = () => {}
  const gw = new CdpGateway(tr)
  tr.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      attachSeq += 1
      return { sessionId: `s-r30-${attachSeq}` }
    }
    if (method === 'Page.getFrameTree') {
      if (!detachedDuringFrameTree && opts?.sessionId === 's-r30-1') {
        detachedDuringFrameTree = true
        // Transient root detach arrives while ensureIsolatedWorld is awaiting refreshFrameTree():
        setTimeout(() => {
          tr.emit('event', {
            method: 'Target.detachedFromTarget',
            params: { sessionId: 's-r30-1' },
          })
        }, 0)
        return { frameTree: { frame: { id: 'f-r30', loaderId: 'L1', url: 'https://r30.example/' }, childFrames: [] } }
      }
      return { frameTree: { frame: { id: 'f-r30', loaderId: 'L1', url: 'https://r30.example/' }, childFrames: [] } }
    }
    if (method === 'Page.createIsolatedWorld') {
      if (opts?.sessionId === 's-r30-1') {
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        throw err
      }
      return { executionContextId: 606 }
    }
    return {}
  }
  await gw.attachPage('t-r30', { url: 'https://r30.example/' })
  // Force ensureIsolatedWorld to call refreshFrameTree() by clearing mainFrameId, then let
  // Target.detachedFromTarget evict record BEFORE Page.createIsolatedWorld calls gw.send():
  gw.getPageRecord('t-r30').mainFrameId = null
  const origSend = gw.send.bind(gw)
  let delayedOnce = false
  gw.send = async (method, params, opts) => {
    if (method === 'Page.createIsolatedWorld' && !delayedOnce) {
      delayedOnce = true
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(gw.getPageRecord('t-r30'), null, 'record must already be evicted before send() begins')
    }
    return origSend(method, params, opts)
  }
  const world = await gw.ensureIsolatedWorld('t-r30')
  assert.equal(world.executionContextId, 606)
  assert.equal(world.sessionId, 's-r30-2', 'must transparently auto-reattach to live root session S2')
})

test('R31 regression: pacOnly guard failure terminates & closes sequentially BEFORE detaching via parentSessionId, child OOPIF sessionId never rebinds to root after transient detach, navigate ignores pre-request L1 on L2 ERR_ABORTED, and evaluateFocusedWriteTarget uses world.sessionId', async () => {
  // 1. P1 #1: Sequential fail-closed order (terminate -> closeTarget -> detach via parentSessionId) for shared_worker, dedicated worker, and OOPIF.
  const order = []
  const trSeq = new EventEmitter()
  trSeq.closed = false
  trSeq.isSessionFresh = () => true
  trSeq.forgetSession = () => {}
  trSeq.rejectSessionPending = () => {}
  trSeq.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      return { sessionId: params?.targetId === 't-owner-oopif' ? 's-owner-oopif' : 's-owner-worker' }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-owner', loaderId: 'L1', url: 'https://r31.example/' }, childFrames: [] } }
    }
    // Add slight delay on terminate & closeTarget so concurrent detach would visibly race ahead.
    if (method === 'Runtime.terminateExecution' || method === 'Target.closeTarget') {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    order.push({ method, params, sessionId: opts?.sessionId ?? null })
    return {}
  }
  const gwSeq = new CdpGateway(trSeq)
  await gwSeq.attachPage('t-owner-oopif', { url: 'https://r31.example/a' })
  await gwSeq.attachPage('t-owner-worker', { url: 'https://r31.example/b' })
  gwSeq.setNavigationGuard(async () => { throw new Error('nav guard failed') })
  gwSeq.setWorkerGuard(async () => { throw new Error('worker guard failed') })

  trSeq.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-owner-oopif',
    params: {
      sessionId: 's-child-oopif',
      targetInfo: { targetId: 'f-child-oopif', type: 'iframe', url: 'https://evil-frame.example/' },
      waitingForDebugger: true,
    },
  })
  trSeq.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-owner-worker',
    params: {
      sessionId: 's-child-worker',
      targetInfo: { targetId: 'w-child-ded', type: 'worker', url: 'https://r31.example/w.js' },
      waitingForDebugger: true,
    },
  })
  trSeq.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-child-sw',
      targetInfo: { targetId: 'sw-target-1', type: 'service_worker', url: 'https://r31.example/sw.js' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(order.some(e => e.method === 'Runtime.runIfWaitingForDebugger'), false)
  const idxOf = (pred) => order.findIndex(pred)
  // OOPIF: terminate -> closeTarget(t-owner-oopif) -> detach(s-child-oopif, sessionId: s-owner-oopif)
  const oTerm = idxOf(e => e.method === 'Runtime.terminateExecution' && e.sessionId === 's-child-oopif')
  const oClose = idxOf(e => e.method === 'Target.closeTarget' && e.params?.targetId === 't-owner-oopif')
  const oDetach = idxOf(e => e.method === 'Target.detachFromTarget' && e.params?.sessionId === 's-child-oopif')
  assert.ok(oTerm >= 0 && oClose > oTerm && oDetach > oClose, `OOPIF must terminate -> closeTarget -> detach sequentially, got ${JSON.stringify(order)}`)
  assert.equal(order[oDetach].sessionId, 's-owner-oopif', 'OOPIF detach must route via parentSessionId, never childSessionId')
  // Dedicated worker: terminate -> closeTarget(t-owner-worker) -> detach(s-child-worker, sessionId: s-owner-worker)
  const wTerm = idxOf(e => e.method === 'Runtime.terminateExecution' && e.sessionId === 's-child-worker')
  const wClose = idxOf(e => e.method === 'Target.closeTarget' && e.params?.targetId === 't-owner-worker')
  const wDetach = idxOf(e => e.method === 'Target.detachFromTarget' && e.params?.sessionId === 's-child-worker')
  assert.ok(wTerm >= 0 && wClose > wTerm && wDetach > wClose, 'dedicated worker must terminate -> close owning page -> detach sequentially')
  assert.equal(order[wDetach].sessionId, 's-owner-worker')
  // ServiceWorker: terminate -> closeTarget(sw-target-1) -> detach(s-child-sw, sessionId: null)
  const swTerm = idxOf(e => e.method === 'Runtime.terminateExecution' && e.sessionId === 's-child-sw')
  const swClose = idxOf(e => e.method === 'Target.closeTarget' && e.params?.targetId === 'sw-target-1')
  const swDetach = idxOf(e => e.method === 'Target.detachFromTarget' && e.params?.sessionId === 's-child-sw')
  assert.ok(swTerm >= 0 && swClose > swTerm && swDetach > swClose, 'service_worker must terminate -> closeTarget(sw) -> detach sequentially')
  assert.equal(order[swDetach].sessionId, null)

  // 2. P2 #1: Child OOPIF sessionId is NEVER misclassified as root session when root transiently detaches.
  let reattachCount = 0
  const dispatchedAxSessions = []
  const trChild = new EventEmitter()
  trChild.closed = false
  trChild.isSessionFresh = () => true
  trChild.forgetSession = () => {}
  trChild.rejectSessionPending = () => {}
  trChild.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      reattachCount += 1
      return { sessionId: `s-r31-root-${reattachCount}` }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r31-main', loaderId: 'L1', url: 'https://r31.example/' }, childFrames: [] } }
    }
    if (method === 'Accessibility.getFullAXTree') {
      dispatchedAxSessions.push(opts?.sessionId)
      if (opts?.sessionId === 's-r31-oopif') {
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        throw err
      }
      return { nodes: [] }
    }
    return {}
  }
  const gwChild = new CdpGateway(trChild)
  await gwChild.attachPage('t-r31-child', { url: 'https://r31.example/' })
  trChild.emit('event', {
    method: 'Target.attachedToTarget',
    sessionId: 's-r31-root-1',
    params: {
      sessionId: 's-r31-oopif',
      targetInfo: { targetId: 'f-r31-oopif', type: 'iframe', url: 'https://cross.example/' },
      waitingForDebugger: false,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  // Transiently detach root session s-r31-root-1 so currentRec becomes null:
  trChild.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-r31-root-1' } })
  assert.equal(gwChild.getPageRecord('t-r31-child'), null)
  // Calling an idempotent command with the OOPIF child sessionId (even without explicit isRootSession: false)
  // must NOT reattach and rebind to the root session:
  await assert.rejects(
    () => gwChild.send('Accessibility.getFullAXTree', {}, { targetId: 't-r31-child', sessionId: 's-r31-oopif' }),
    /Session with given id not found/,
  )
  assert.equal(reattachCount, 1, 'child OOPIF sessionId must never trigger root auto-reattach')
  assert.deepEqual(dispatchedAxSessions, ['s-r31-oopif'])
  // Calling with the genuinely detached root sessionId s-r31-root-1 DOES auto-reattach:
  await gwChild.send('Accessibility.getFullAXTree', {}, { targetId: 't-r31-child', sessionId: 's-r31-root-1' })
  assert.equal(reattachCount, 2, 'detached root sessionId still auto-reattaches cleanly')
  assert.deepEqual(dispatchedAxSessions, ['s-r31-oopif', 's-r31-root-2'])

  // 3. P2 #2: navigate(urlB) must NOT adopt an older pre-request commit L1 when L2 aborts with ERR_ABORTED.
  const trNav = new EventEmitter()
  trNav.closed = false
  trNav.isSessionFresh = () => true
  trNav.forgetSession = () => {}
  trNav.rejectSessionPending = () => {}
  trNav.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-r31-nav' }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r31-nav', loaderId: 'L1', url: 'https://r31.example/old' }, childFrames: [] } }
    }
    if (method === 'Page.navigate') {
      // Simulate prior in-flight navigation L1 committing & loading BEFORE Page.navigate returns L2:
      trNav.emit('event', {
        sessionId: 's-r31-nav',
        method: 'Page.frameNavigated',
        params: { frame: { id: 'f-r31-nav', loaderId: 'L1', url: 'https://r31.example/old' } },
      })
      trNav.emit('event', {
        sessionId: 's-r31-nav',
        method: 'Page.domContentEventFired',
        params: {},
      })
      setTimeout(() => {
        trNav.emit('event', {
          sessionId: 's-r31-nav',
          method: 'Network.loadingFailed',
          params: { loaderId: 'L2', type: 'Document', errorText: 'net::ERR_ABORTED', canceled: true },
        })
      }, 15)
      return { frameId: 'f-r31-nav', loaderId: 'L2' }
    }
    return {}
  }
  const gwNav = new CdpGateway(trNav)
  await gwNav.attachPage('t-r31-nav', { url: 'about:blank' })
  const actNav = new ActionDispatcher(gwNav, new ElementResolver(gwNav, new PageRefRegistry()))
  await assert.rejects(
    () => actNav.navigate('t-r31-nav', 'https://r31.example/new', { timeoutMs: 3_000 }),
    /ERR_ABORTED/,
    'navigate(urlB) must reject on L2 ERR_ABORTED instead of falsely resolving on stale prior L1',
  )

  // 4. P2 #3: evaluateFocusedWriteTarget dispatches Runtime.evaluate / DOM.describeNode / Runtime.releaseObject to world.sessionId after root reattach.
  let focusAttach = 0
  const focusRpcSessions = []
  const trFocus = new EventEmitter()
  trFocus.closed = false
  trFocus.isSessionFresh = () => true
  trFocus.forgetSession = () => {}
  trFocus.rejectSessionPending = () => {}
  trFocus.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      focusAttach += 1
      return { sessionId: `s-r31-focus-${focusAttach}` }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r31-focus', loaderId: 'L1', url: 'https://r31.example/form' }, childFrames: [] } }
    }
    if (method === 'Page.createIsolatedWorld') {
      return { executionContextId: opts?.sessionId === 's-r31-focus-2' ? 777 : 776 }
    }
    if (method === 'Runtime.evaluate') {
      focusRpcSessions.push({ method, sessionId: opts?.sessionId, returnByValue: params?.returnByValue })
      if (params?.returnByValue === true) {
        // First hop sees a cross-origin iframe, then transiently detaches root session S1:
        if (opts?.sessionId === 's-r31-focus-1') {
          trFocus.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-r31-focus-1' } })
          return { result: { value: { kind: 'cross-origin-frame' } } }
        }
        return { result: { value: { kind: 'result', action: { kind: 'post', label: 'Submit' } } } }
      }
      assert.equal(opts?.sessionId, 's-r31-focus-2', 'Runtime.evaluate must dispatch to reattached world.sessionId S2')
      return { result: { objectId: 'obj-frame-1' } }
    }
    if (method === 'DOM.describeNode') {
      focusRpcSessions.push({ method, sessionId: opts?.sessionId })
      assert.equal(opts?.sessionId, 's-r31-focus-2', 'DOM.describeNode must dispatch to reattached world.sessionId S2')
      return { node: { frameId: 'f-r31-focus', backendNodeId: 99 } }
    }
    if (method === 'Runtime.releaseObject') {
      focusRpcSessions.push({ method, sessionId: opts?.sessionId })
      assert.equal(opts?.sessionId, 's-r31-focus-2', 'Runtime.releaseObject must dispatch to reattached world.sessionId S2')
      return {}
    }
    return {}
  }
  const gwFocus = new CdpGateway(trFocus)
  await gwFocus.attachPage('t-r31-focus', { url: 'https://r31.example/form' })
  const ctxFocus = createCdpContext({ gateway: gwFocus, botId: 'b-r31' })
  const pageFocus = ctxFocus.pageByTargetId('t-r31-focus')
  await pageFocus.evaluateFocusedWriteTarget(() => null, 'https://r31.example/form')
  assert.ok(focusRpcSessions.some(r => r.method === 'Runtime.evaluate' && r.returnByValue === false && r.sessionId === 's-r31-focus-2'))
  assert.ok(focusRpcSessions.some(r => r.method === 'DOM.describeNode' && r.sessionId === 's-r31-focus-2'))
  assert.ok(focusRpcSessions.some(r => r.method === 'Runtime.releaseObject' && r.sessionId === 's-r31-focus-2'))
})

test('R32 regression: navigate/back settle immediately on beforeunload dialogs and download ERR_ABORTED, and evaluateFocusedWriteTarget/setInterceptFileChooserDialog reattach after transient root detach', async () => {
  // 1. P1 #1a: navigate() returns promptly when beforeunload dialog holds Page.navigate open.
  const trDlg = new EventEmitter()
  trDlg.closed = false
  trDlg.isSessionFresh = () => true
  trDlg.forgetSession = () => {}
  trDlg.rejectSessionPending = () => {}
  trDlg.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-r32-dlg' }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r32-dlg', loaderId: 'L1', url: 'https://r32.example/dirty' }, childFrames: [] } }
    }
    if (method === 'Page.navigate') {
      setTimeout(() => {
        trDlg.emit('event', {
          sessionId: 's-r32-dlg',
          method: 'Page.javascriptDialogOpening',
          params: { type: 'beforeunload', message: 'Leave site?', url: 'https://r32.example/dirty' },
        })
      }, 15)
      // Simulate Chromium holding Page.navigate response until the beforeunload dialog is answered:
      return new Promise(() => {})
    }
    if (method === 'Page.getNavigationHistory') {
      return { currentIndex: 1, entries: [{ id: 10, url: 'https://r32.example/prev' }, { id: 11, url: 'https://r32.example/dirty' }] }
    }
    if (method === 'Page.navigateToHistoryEntry') {
      setTimeout(() => {
        trDlg.emit('event', {
          sessionId: 's-r32-dlg',
          method: 'Page.javascriptDialogOpening',
          params: { type: 'beforeunload', message: 'Leave back?', url: 'https://r32.example/dirty' },
        })
      }, 15)
      return new Promise(() => {})
    }
    if (method === 'Page.handleJavaScriptDialog') {
      trDlg.emit('event', {
        sessionId: 's-r32-dlg',
        method: 'Page.javascriptDialogClosed',
        params: { result: Boolean(params?.accept), userInput: '' },
      })
      return {}
    }
    return {}
  }
  const gwDlg = new CdpGateway(trDlg)
  await gwDlg.attachPage('t-r32-dlg', { url: 'https://r32.example/dirty' })
  const actDlg = new ActionDispatcher(gwDlg, new ElementResolver(gwDlg, new PageRefRegistry()))
  const tNav0 = Date.now()
  const navRes = await actDlg.navigate('t-r32-dlg', 'https://r32.example/away', { timeoutMs: 5_000 })
  assert.ok(Date.now() - tNav0 < 1_000, 'navigate() must return immediately when beforeunload opens')
  assert.equal(navRes.interruptedByDialog, true)
  assert.equal(gwDlg.getOpenDialog('t-r32-dlg')?.type, 'beforeunload')
  // Dismiss beforeunload and verify back() also returns promptly on beforeunload:
  await gwDlg.handleDialog('t-r32-dlg', { accept: false })
  const tBack0 = Date.now()
  const backRes = await actDlg.back('t-r32-dlg')
  assert.ok(Date.now() - tBack0 < 1_000, 'back() must return immediately when beforeunload opens')
  assert.equal(backRes, true)
  assert.equal(gwDlg.getOpenDialog('t-r32-dlg')?.type, 'beforeunload')

  // 2. P1 #1b: navigate() does not throw net::ERR_ABORTED when Browser.downloadWillBegin fires for a direct download URL.
  const trDl = new EventEmitter()
  trDl.closed = false
  trDl.isSessionFresh = () => true
  trDl.forgetSession = () => {}
  trDl.rejectSessionPending = () => {}
  trDl.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-r32-dl' }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r32-dl', loaderId: 'L1', url: 'https://r32.example/' }, childFrames: [] } }
    }
    if (method === 'Page.navigate') {
      // Simulate Chromium returning errorText: net::ERR_ABORTED right before Browser.downloadWillBegin arrives:
      setTimeout(() => {
        trDl.emit('event', {
          method: 'Browser.downloadWillBegin',
          params: { frameId: 'f-r32-dl', guid: 'dl-r32', url: 'https://r32.example/report.pdf', suggestedFilename: 'report.pdf' },
        })
      }, 15)
      return { frameId: 'f-r32-dl', loaderId: 'L2', errorText: 'net::ERR_ABORTED' }
    }
    return {}
  }
  const gwDl = new CdpGateway(trDl)
  await gwDl.attachPage('t-r32-dl', { url: 'https://r32.example/' })
  const actDl = new ActionDispatcher(gwDl, new ElementResolver(gwDl, new PageRefRegistry()))
  await actDl.navigate('t-r32-dl', 'https://r32.example/report.pdf', { timeoutMs: 3_000 })

  // 3. P1 #2: evaluateFocusedWriteTarget() and setInterceptFileChooserDialog(true) reattach after transient root detach instead of failing open.
  let reattachSeq = 0
  let interceptedOnSession = null
  const trRe = new EventEmitter()
  trRe.closed = false
  trRe.isSessionFresh = () => true
  trRe.forgetSession = () => {}
  trRe.rejectSessionPending = () => {}
  trRe.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      reattachSeq += 1
      return { sessionId: `s-r32-re-${reattachSeq}` }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r32-re', loaderId: 'L1', url: 'https://r32.example/pay' }, childFrames: [] } }
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 808 }
    if (method === 'Runtime.evaluate') {
      return { result: { value: { kind: 'result', action: { kind: 'payment', label: 'Pay now' } } } }
    }
    if (method === 'Page.setInterceptFileChooserDialog') {
      interceptedOnSession = opts?.sessionId
      return {}
    }
    return {}
  }
  const gwRe = new CdpGateway(trRe)
  await gwRe.attachPage('t-r32-re', { url: 'https://r32.example/pay' })
  const ctxRe = createCdpContext({ gateway: gwRe, botId: 'b-r32' })
  const pageRe = ctxRe.pageByTargetId('t-r32-re')
  // Transiently detach root session S1 (without Target.targetDestroyed):
  trRe.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-r32-re-1' } })
  assert.equal(gwRe.getPageRecord('t-r32-re'), null)
  const focused = await pageRe.evaluateFocusedWriteTarget(() => null, 'https://r32.example/pay')
  assert.equal(focused.action?.kind, 'payment', 'evaluateFocusedWriteTarget must reattach and preserve payment guard after transient detach')
  assert.equal(reattachSeq, 2)
  // Transiently detach S2 again and verify setInterceptFileChooserDialog(true) reattaches to S3:
  trRe.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-r32-re-2' } })
  assert.equal(gwRe.getPageRecord('t-r32-re'), null)
  await pageRe.setInterceptFileChooserDialog(true)
  assert.equal(reattachSeq, 3)
  assert.equal(interceptedOnSession, 's-r32-re-3', 'setInterceptFileChooserDialog(true) must reattach and arm interception')
})

test('R33 regression: SnapshotEngine preserves visibility:visible descendants inside visibility:hidden ancestors, guard failure emits targetDestroyed even when closeTarget fails, and launchNativeBrowser cleans up ephemeralDir on proxy setup failure', async () => {
  // 1. P2 #2: visibility:visible descendant inside visibility:hidden wrapper stays visible & gets ref, while hidden sibling text and display:none subtrees are pruned.
  const trVis = new EventEmitter()
  trVis.closed = false
  trVis.isSessionFresh = () => true
  trVis.forgetSession = () => {}
  trVis.rejectSessionPending = () => {}
  trVis.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-r33-vis' }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r33-vis', loaderId: 'L1', url: 'https://r33.example/' }, childFrames: [] } }
    }
    if (method === 'Page.getLayoutMetrics') {
      return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 860 } }
    }
    if (method === 'Accessibility.getFullAXTree') {
      return {
        nodes: [
          { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '5'] },
          { nodeId: '2', role: { value: 'generic' }, backendDOMNodeId: 100, childIds: ['3', '4'] },
          { nodeId: '3', role: { value: 'StaticText' }, name: { value: 'Hidden wrapper text' } },
          { nodeId: '4', role: { value: 'button' }, name: { value: 'Visible Popover Action' }, backendDOMNodeId: 101, childIds: [] },
          { nodeId: '5', role: { value: 'generic' }, backendDOMNodeId: 200, childIds: ['6'] },
          { nodeId: '6', role: { value: 'button' }, name: { value: 'Inside Display None' }, backendDOMNodeId: 201, childIds: [] },
        ],
      }
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      return {
        strings: ['DIV', 'BUTTON', 'block', 'none', 'hidden', 'visible', '1'],
        documents: [{
          nodes: {
            backendNodeId: [100, 101, 200, 201],
            nodeName: [0, 1, 0, 1],
            attributes: [[], [], [], []],
          },
          layout: {
            nodeIndex: [0, 1, 2, 3],
            bounds: [[0, 0, 400, 200], [20, 20, 120, 40], [0, 0, 100, 100], [10, 10, 80, 30]],
            styles: [[2, 4, 6], [2, 5, 6], [3, 5, 6], [2, 5, 6]],
          },
        }],
      }
    }
    return {}
  }
  const gwVis = new CdpGateway(trVis)
  await gwVis.attachPage('t-r33-vis', { url: 'https://r33.example/' })
  const snapVis = await new SnapshotEngine(gwVis, new PageRefRegistry()).capture('t-r33-vis', { includeStableLocator: false })
  assert.match(snapVis.content, /button "Visible Popover Action" \[ref=e\d+\]/, 'visibility:visible descendant inside visibility:hidden ancestor must be kept with a ref')
  assert.doesNotMatch(snapVis.content, /Hidden wrapper text/, 'plain text inheriting visibility:hidden must stay pruned')
  assert.doesNotMatch(snapVis.content, /Inside Display None/, 'display:none subtree must stay pruned')

  // 2. P2 #6: When paused page guardPhase fails AND Target.closeTarget rejects, gateway still emits targetDestroyed so CdpContext evicts the page.
  const trGuardFail = new EventEmitter()
  trGuardFail.closed = false
  trGuardFail.isSessionFresh = () => true
  trGuardFail.forgetSession = () => {}
  trGuardFail.rejectSessionPending = () => {}
  trGuardFail.send = async (method) => {
    if (method === 'Target.closeTarget') throw new Error('transport blip during closeTarget')
    return {}
  }
  const gwGuardFail = new CdpGateway(trGuardFail)
  gwGuardFail.setNavigationGuard(async () => { throw new Error('mandatory guard failed') })
  const ctxGuardFail = createCdpContext({ gateway: gwGuardFail, botId: 'b-r33-gf' })
  trGuardFail.emit('event', {
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 's-r33-gf',
      targetInfo: { targetId: 't-r33-gf', type: 'page', url: 'https://evil.example/' },
      waitingForDebugger: true,
    },
  })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(ctxGuardFail.pageByTargetId('t-r33-gf'), undefined, 'CdpContext must evict guard-failed page even if Target.closeTarget throws')
  assert.equal(ctxGuardFail.pages().length, 0)

  // 3. P2 #1: launchNativeBrowser cleans up ephemeral dsb-cdp-profile-* directory if proxy setup fails.
  const beforeDirs = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsb-cdp-profile-')))
  await assert.rejects(
    () => launchNativeBrowser({
      executablePath: process.execPath,
      detectSystemProxy: async () => { throw new Error('simulated system proxy failure') },
      upstreamResolver: undefined,
    }),
    /simulated system proxy failure|Failed to start|exited/i,
  )
  // Even when detectSystemProxy swallows errors internally, forcing createBrowserGuardProxy failure via an unwritable/broken hook must clean up ephemeralDir:
  const afterDirs = new Set(readdirSync(tmpdir()).filter(n => n.startsWith('dsb-cdp-profile-')))
  const leaked = [...afterDirs].filter(n => !beforeDirs.has(n))
  assert.deepEqual(leaked, [], 'launchNativeBrowser must not leak ephemeral dsb-cdp-profile-* dirs on setup failure')
})

test('R34 regression: fill/pressKeyOnNode dispatch Input.* to reattached root session S2, DOMSnapshot.captureSnapshot auto-reattaches on root detach, and computeActionPoint rejects off-viewport main-frame elements', async () => {
  // 1. P1 #1: After transient root detach S1 -> S2, fill() and pressKeyOnNode() dispatch Input.insertText and Input.dispatchKeyEvent to live S2.
  let attachCount = 0
  const dispatchedInputs = []
  const trFill = new EventEmitter()
  trFill.closed = false
  trFill.isSessionFresh = () => true
  trFill.forgetSession = () => {}
  trFill.rejectSessionPending = () => {}
  trFill.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      attachCount += 1
      return { sessionId: `s-r34-${attachCount}` }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r34', loaderId: 'L1', url: 'https://r34.example/' }, childFrames: [] } }
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 901 }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-r34' } }
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: { ok: true, isTextInput: true, tag: 'input' } } }
    }
    if (method === 'DOM.focus') {
      if (opts?.sessionId === 's-r34-1') {
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        throw err
      }
      return {}
    }
    if (method === 'Input.insertText' || method === 'Input.dispatchKeyEvent') {
      dispatchedInputs.push({ method, sessionId: opts?.sessionId })
      if (opts?.sessionId === 's-r34-1') {
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        throw err
      }
      return {}
    }
    return {}
  }
  const gwFill = new CdpGateway(trFill)
  await gwFill.attachPage('t-r34', { url: 'https://r34.example/' })
  const actFill = new ActionDispatcher(gwFill, new ElementResolver(gwFill, new PageRefRegistry()))
  const resolvedOnS1 = {
    targetId: 't-r34',
    sessionId: 's-r34-1',
    frameId: 'f-r34',
    backendNodeId: 42,
    frameProvenance: 'main',
    ref: 'e1',
  }
  // Detach root S1 right before fill():
  trFill.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-r34-1' } })
  const fillRes = await actFill.fill('t-r34', resolvedOnS1, 'hello')
  assert.equal(fillRes.ok, true)
  assert.equal(attachCount, 2)
  assert.deepEqual(dispatchedInputs, [{ method: 'Input.insertText', sessionId: 's-r34-2' }])
  // Detach S2 right before pressKeyOnNode() (still passing stale S1 resolved ref):
  trFill.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-r34-2' } })
  await actFill.pressKeyOnNode('t-r34', resolvedOnS1, 'Enter')
  assert.ok(dispatchedInputs.some(d => d.method === 'Input.dispatchKeyEvent' && d.sessionId === 's-r34-3'))

  // 2. P2 #1: DOMSnapshot.captureSnapshot auto-reattaches on transient root detach so autocomplete redaction & geometry are preserved.
  let snapAttach = 0
  const trSnap = new EventEmitter()
  trSnap.closed = false
  trSnap.isSessionFresh = () => true
  trSnap.forgetSession = () => {}
  trSnap.rejectSessionPending = () => {}
  trSnap.send = async (method, params, opts) => {
    if (method === 'Target.attachToTarget') {
      snapAttach += 1
      return { sessionId: `s-r34-snap-${snapAttach}` }
    }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r34-snap', loaderId: 'L1', url: 'https://r34.example/pay' }, childFrames: [] } }
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      if (opts?.sessionId === 's-r34-snap-1') {
        const err = new Error('Session with given id not found')
        err.cdpMessage = 'Session with given id not found'
        throw err
      }
      return { strings: [], documents: [] }
    }
    return {}
  }
  const gwSnap = new CdpGateway(trSnap)
  await gwSnap.attachPage('t-r34-snap', { url: 'https://r34.example/pay' })
  trSnap.emit('event', { method: 'Target.detachedFromTarget', params: { sessionId: 's-r34-snap-1' } })
  const domSnap = await gwSnap.send('DOMSnapshot.captureSnapshot', { computedStyles: ['display', 'visibility', 'opacity'] }, {
    targetId: 't-r34-snap',
    sessionId: 's-r34-snap-1',
    isRootSession: true,
  })
  assert.deepEqual(domSnap, { strings: [], documents: [] }, 'DOMSnapshot.captureSnapshot must auto-reattach on detached root session')
  assert.equal(snapAttach, 2)

  // 3. P2 #2: computeActionPoint rejects main-frame elements with check.inViewport === false when checkClickability is true.
  const trOff = new EventEmitter()
  trOff.closed = false
  trOff.isSessionFresh = () => true
  trOff.forgetSession = () => {}
  trOff.rejectSessionPending = () => {}
  trOff.send = async (method) => {
    if (method === 'Target.attachToTarget') return { sessionId: 's-r34-off' }
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'f-r34-off', loaderId: 'L1', url: 'https://r34.example/' }, childFrames: [] } }
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 902 }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-off' } }
    if (method === 'Runtime.callFunctionOn') {
      return { result: { value: { ok: true, x: -2000, y: 40, inViewport: false } } }
    }
    return {}
  }
  const gwOff = new CdpGateway(trOff)
  await gwOff.attachPage('t-r34-off', { url: 'https://r34.example/' })
  const resOff = new ElementResolver(gwOff, new PageRefRegistry())
  await assert.rejects(
    () => resOff.computeActionPoint({
      targetId: 't-r34-off',
      sessionId: 's-r34-off',
      frameId: 'f-r34-off',
      backendNodeId: 77,
      frameProvenance: 'main',
      ref: 'e9',
    }, { checkClickability: true }),
    err => err?.code === BROWSER_ERROR_CODES.ELEMENT_NOT_FOUND && /outside the visible viewport/i.test(err.message),
    'off-viewport main-frame elements must be rejected when checkClickability is true',
  )
})
