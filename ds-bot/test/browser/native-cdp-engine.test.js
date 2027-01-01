import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { BROWSER_ERROR_CODES } from '../../src/host/browser/cdp/errors.js'
import { gateScope } from '../../src/host/browser/gate.js'
import { openBotBrowser } from '../../src/host/browser/session.js'
import { createAutoFetchProvider, createNativeCdpBrowserFetch } from '../../web-fetch.js'

const browserOptions = process.env.BROWSER_EXECUTABLE_PATH
  ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH }
  : {}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

async function startFixtureServers() {
  // Cross-origin frame server (distinct localhost port = distinct origin = real Chromium OOPIF!).
  const oopifServer = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><html><head><title>OOPIF Child</title></head><body>
      <main>
        <button id="oopif-btn" onclick="document.getElementById('oopif-out').textContent='OOPIF_CLICKED'">Cross Origin Action</button>
        <span id="oopif-out">idle</span>
      </main>
    </body></html>`)
  })
  await new Promise(resolve => oopifServer.listen(0, '127.0.0.1', resolve))
  const oopifOrigin = `http://127.0.0.1:${oopifServer.address().port}`

  const mainServer = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const sendHtml = (html) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
    }

    if (pathname === '/anti-detect') {
      // Classic main-world Runtime.enable detection trap: Error.stack getter is ONLY
      // invoked when CDP Runtime.enable serializes console.debug arguments in the main world.
      sendHtml(`<!doctype html><html><head><title>Anti-Detect</title></head><body>
        <div id="probe-status">clean</div>
        <button id="ok-btn" onclick="document.getElementById('probe-status').textContent='clicked'">Continue</button>
        <script>
          window.__runtimeEnabledDetected = false;
          const trap = new Error('probe');
          Object.defineProperty(trap, 'stack', {
            get() {
              window.__runtimeEnabledDetected = true;
              document.getElementById('probe-status').textContent = 'DETECTED';
              return 'trapped';
            }
          });
          console.debug(trap);
          window.__webdriverFlag = navigator.webdriver;
        </script>
      </body></html>`)
      return
    }

    if (pathname === '/complex') {
      sendHtml(`<!doctype html><html><head><title>Complex DOM</title></head><body>
        <h1>Main Page</h1>
        <button id="top-btn" onclick="document.getElementById('result').textContent='TOP_OK'">Top Button</button>
        <button id="disabled-btn" aria-disabled="true" onclick="document.getElementById('result').textContent='SHOULD_NOT_CLICK'">Disabled Action</button>
        <input id="secret-input" type="password" aria-label="Secret passcode" oninput="document.getElementById('secret-len').textContent=String(this.value.length)">
        <span id="secret-len">0</span>
        <input id="public-box" type="text" aria-label="Public note">
        <input id="readonly-pass" type="password" readonly aria-label="Readonly passcode">
        <input id="disabled-pass" type="password" disabled aria-label="Disabled passcode">
        <input id="hijack-pass" type="password" aria-label="Hijack passcode" onfocus="document.getElementById('public-box').focus()">
        <input id="zero-opacity-check" type="checkbox" aria-label="Hidden visual toggle" style="opacity:0;width:16px;height:16px">
        <fieldset disabled>
          <legend><input id="legend-input" type="text" aria-label="Legend field"></legend>
          <input id="fieldset-disabled-input" type="text" aria-label="Disabled fieldset field">
        </fieldset>
        <select id="disabled-select" disabled aria-label="Disabled dropdown"><option value="a">A</option></select>
        <select id="partial-select" aria-label="Partial dropdown"><option value="ok">OK</option><option value="nope" disabled>Nope</option></select>
        <div id="rich-editor" contenteditable="true" role="textbox" aria-label="Rich editor" style="min-height:24px;border:1px solid #999"><img alt="old-attachment" src="data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs="></div>
        <div id="shadow-host"><span>Slotted Submit</span></div>
        <p id="result">none</p>
        <iframe id="cross-frame" src="${oopifOrigin}/" width="320" height="120" style="border:1px solid #ccc;display:block;margin-top:8px"></iframe>
        <div style="height:2200px">Spacer</div>
        <button id="below-fold-btn" onclick="document.getElementById('result').textContent='BELOW_CLICKED'">Below Fold Action</button>
        <script>
          const host = document.getElementById('shadow-host');
          const root = host.attachShadow({ mode: 'closed' });
          root.innerHTML = '<button id="inner-shadow-btn"><slot></slot></button>';
          root.querySelector('#inner-shadow-btn').addEventListener('click', () => {
            document.getElementById('result').textContent = 'SHADOW_OK';
          });
        </script>
      </body></html>`)
      return
    }

    if (pathname === '/dialog') {
      sendHtml(`<!doctype html><html><head><title>Dialog Page</title></head><body>
        <button id="trigger-confirm" onclick="setTimeout(() => { document.getElementById('dlg-out').textContent = confirm('Proceed?') ? 'ACCEPTED' : 'DISMISSED'; }, 10)">Open Confirm</button>
        <button id="sync-confirm" onclick="document.getElementById('dlg-out').textContent = confirm('Sync proceed?') ? 'SYNC_ACCEPTED' : 'SYNC_DISMISSED'">Open Sync Confirm</button>
        <p id="dlg-out">waiting</p>
      </body></html>`)
      return
    }

    if (pathname === '/page-b') {
      sendHtml(`<!doctype html><html><head><title>Page B</title></head><body>
        <main><h1 id="top-b">Arrived Page B</h1><button id="b-btn">Second Page Button</button><section id="sec-b">Section B</section></main>
      </body></html>`)
      return
    }

    if (pathname === '/strict-csp') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'",
      })
      res.end(`<!doctype html><html><head><title>Strict CSP</title></head><body>
        <form method="get" action="/page-b">
          <input name="q" aria-label="CSP query">
          <button type="submit">CSP Submit</button>
        </form>
      </body></html>`)
      return
    }

    if (pathname === '/fetch-spa') {
      sendHtml(`<!doctype html><html><head><title>SPA Fetch</title></head><body>
        <div id="app">loading</div>
        <script>
          setTimeout(() => {
            document.getElementById('app').innerHTML = '<h1>Hydrated Native CDP Content</h1><p>Zero Playwright runtime dependency.</p>';
          }, 30);
        </script>
      </body></html>`)
      return
    }

    res.writeHead(404)
    res.end('not found')
  })
  await new Promise(resolve => mainServer.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${mainServer.address().port}`
  const close = async () => {
    await Promise.all([closeHttpServer(mainServer), closeHttpServer(oopifServer)])
  }
  return { baseUrl, oopifOrigin, close }
}

test('native CDP engine passes anti-detect probe, viewport vs full/subtree snapshots, stale-ref tombstones, OOPIF + closed Shadow DOM, blindFill, dialogs, ledger finish, and stateful TS script', async (t) => {
  const { baseUrl, close: closeServers } = await startFixtureServers()
  const dir = mkdtempSync(join(tmpdir(), 'dsb-native-cdp-e2e-'))
  let session = null
  t.after(async () => {
    await session?.close().catch(() => {})
    await closeServers()
    rmSync(dir, { recursive: true, force: true })
  })

  session = await openBotBrowser({
    botId: 'native-e2e',
    profileRoot: dir,
    headless: true,
    ...browserOptions,
  })

  // 1. Zero main-world Runtime.enable + AutomationControlled disabled.
  await session.open(`${baseUrl}/anti-detect`)
  const snapAnti = await session.snapshotText()
  assert.match(snapAnti, /Continue/u)
  assert.doesNotMatch(snapAnti, /DETECTED/u)
  const probeRaw = await session.runScript(`
    const status: string = await snapshot();
    return JSON.stringify({ hasClean: status.includes('clean'), hasDetected: status.includes('DETECTED') });
  `)
  const probe = JSON.parse(probeRaw)
  assert.equal(probe.hasClean, true)
  assert.equal(probe.hasDetected, false)
  // Verify unprefixed @N / [ref=@N] ref alias works on docGen 1 refs.
  const antiRef = /button "Continue"[^\n]*\[ref=(e\d+)\]/u.exec(snapAnti)?.[1]
  assert.ok(antiRef, `expected docGen-1 ref for Continue button in:\n${snapAnti}`)
  await session.hover(`@${antiRef.slice(1)}`)

  // 2. Viewport-first default snapshot omits below-the-fold button until full_page or query.
  await session.open(`${baseUrl}/complex`)
  const vpSnap = await session.snapshotText()
  assert.match(vpSnap, /Top Button/u)
  assert.match(vpSnap, /Cross Origin Action/u, 'OOPIF interactive button should appear in unified snapshot')
  assert.doesNotMatch(vpSnap, /Below Fold Action/u, 'default viewport snapshot should exclude far below-fold elements')

  const fullSnap = await session.snapshotText({ scope: 'full_page' })
  assert.match(fullSnap, /Below Fold Action/u, 'full_page scope includes below-fold elements')

  // Invalid subtree without root rejects cleanly.
  await assert.rejects(
    () => session.snapshotText({ scope: 'subtree' }),
    err => err?.code === BROWSER_ERROR_CODES.INVALID_ARGUMENT,
  )

  // 3. Closed Shadow DOM + <slot> click and OOPIF cross-origin button click via snapshot refs.
  const shadowRef = /button "Slotted Submit"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(fullSnap)?.[1]
  assert.ok(shadowRef, `expected ref for closed Shadow DOM button in:\n${fullSnap}`)
  await session.click(shadowRef)
  const afterShadow = await session.snapshotText()
  assert.match(afterShadow, /SHADOW_OK/u)

  // Verify @fNeM / [ref=F2EM] / uppercase ref aliases AND subtree snapshot sibling ref preservation.
  const topBtnRef = /button "Top Button"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterShadow)?.[1]
  const shadowRefAfter = /button "Slotted Submit"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterShadow)?.[1]
  assert.ok(topBtnRef && shadowRefAfter)
  // Taking a subtree snapshot rooted on a sibling ref must NOT wipe out topBtnRef!
  const subSnap = await session.snapshotText({ scope: 'subtree', root: shadowRefAfter })
  assert.match(subSnap, /Slotted Submit/u)
  await session.click(`@${topBtnRef}`)
  const afterAtClick = await session.snapshotText()
  assert.match(afterAtClick, /TOP_OK/u)

  const oopifRef = /button "Cross Origin Action"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterAtClick)?.[1]
  assert.ok(oopifRef, `expected ref for OOPIF button in:\n${afterAtClick}`)
  await session.click(`[ref=${oopifRef.toUpperCase()}]`)
  const afterOopif = await session.snapshotText()
  assert.match(afterOopif, /OOPIF_CLICKED/u)

  // aria-disabled button refuses click cleanly.
  const disabledRef = /button "Disabled Action"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterOopif)?.[1]
  assert.ok(disabledRef, 'expected ref for disabled button')
  await assert.rejects(
    () => session.click(disabledRef),
    err => err?.code === BROWSER_ERROR_CODES.ELEMENT_DISABLED,
  )

  // 4. blindFill writes password input without echoing plaintext in snapshot,
  // and fails closed on disabled, readonly, and focus-hijacked inputs without leaking secrets.
  const passRef = /Secret passcode[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterOopif)?.[1]
  assert.ok(passRef, 'expected ref for password input')
  await session.blindFill(passRef, 'TopSecret99!')
  const afterPass = await session.snapshotText()
  assert.doesNotMatch(afterPass, /TopSecret99!/u, 'password value must never leak in snapshot')
  assert.match(afterPass, /12/u, 'oninput length confirms 12-char password was entered')

  // opacity: 0 accessible checkbox must remain discoverable in snapshots.
  assert.match(afterPass, /Hidden visual toggle/u, 'opacity: 0 accessible controls must not be pruned')

  // Focus a public input first, then attempt blindFill on disabled, readonly, and focus-hijacking targets:
  // all three must fail closed and NEVER leak the secret into Public note!
  const publicRef = /Public note[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterPass)?.[1]
  const readonlyPassRef = /Readonly passcode[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterPass)?.[1]
  const disabledPassRef = /Disabled passcode[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterPass)?.[1]
  const hijackPassRef = /Hijack passcode[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterPass)?.[1]
  assert.ok(publicRef && readonlyPassRef && disabledPassRef && hijackPassRef)
  await session.type(publicRef, 'public-safe')
  await assert.rejects(() => session.blindFill(disabledPassRef, 'LEAK_DISABLED'), err => err?.code === BROWSER_ERROR_CODES.ELEMENT_DISABLED)
  await assert.rejects(() => session.blindFill(readonlyPassRef, 'LEAK_READONLY'), err => err?.code === BROWSER_ERROR_CODES.INVALID_ARGUMENT)
  await assert.rejects(() => session.blindFill(hijackPassRef, 'LEAK_HIJACK'), err => err?.code === BROWSER_ERROR_CODES.INVALID_ARGUMENT)
  const afterBlindGuards = await session.snapshotText()
  assert.doesNotMatch(afterBlindGuards, /LEAK_DISABLED|LEAK_READONLY|LEAK_HIJACK/u, 'blindFill must never leak secret into previously focused field')
  assert.match(afterBlindGuards, /public-safe/u)

  // First-legend input inside <fieldset disabled> MUST remain editable, while non-legend fieldset input rejects disabled.
  const legendRef = /Legend field[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterBlindGuards)?.[1]
  const fsDisabledRef = /Disabled fieldset field[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterBlindGuards)?.[1]
  const richRef = /Rich editor[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterBlindGuards)?.[1]
  assert.ok(legendRef && fsDisabledRef && richRef, `expected legend/fieldset/rich refs in:\n${afterBlindGuards}`)
  await session.type(legendRef, 'legend-ok')
  await assert.rejects(() => session.blindFill(fsDisabledRef, 'NOPE'), err => err?.code === BROWSER_ERROR_CODES.ELEMENT_DISABLED)

  // Disabled <select> and <option disabled> must reject with ELEMENT_DISABLED.
  const disabledDropRef = /Disabled dropdown[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterBlindGuards)?.[1]
  const partialDropRef = /Partial dropdown[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterBlindGuards)?.[1]
  assert.ok(disabledDropRef && partialDropRef)
  await assert.rejects(() => session.select(disabledDropRef, ['a']), err => err?.code === BROWSER_ERROR_CODES.ELEMENT_DISABLED)
  await assert.rejects(() => session.select(partialDropRef, ['nope']), err => err?.code === BROWSER_ERROR_CODES.ELEMENT_DISABLED)
  await session.select(partialDropRef, ['ok'])

  // Rich-text contenteditable containing only an <img> attachment must clear the <img> when filled.
  await session.type(richRef, 'fresh-text')
  const afterRich = await session.snapshotText()
  assert.match(afterRich, /legend-ok/u)
  assert.match(afterRich, /fresh-text/u)
  assert.doesNotMatch(afterRich, /old-attachment/u, 'fill must remove prior <img> child inside contenteditable')

  // 4b. browser_exec findRef() can find and click a below-the-fold ref not in the default viewport snapshot.
  const belowScriptRes = await session.runScript(`
    const ref = await findRef('Below Fold Action', 'button');
    if (!ref) throw new Error('missing below-fold ref');
    await click(ref);
    const full = await snapshot({ scope: 'full_page' });
    return full.includes('BELOW_CLICKED') ? 'BELOW_OK' : 'MISSING';
  `)
  assert.equal(belowScriptRes, 'BELOW_OK')

  // 4c. Strict CSP (script-src 'none') must NOT fail evaluateOnNode with EvalError.
  await session.open(`${baseUrl}/strict-csp`)
  const cspSnap = await session.snapshotText()
  const cspInputRef = /CSP query[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(cspSnap)?.[1]
  const cspBtnRef = /CSP Submit[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(cspSnap)?.[1]
  assert.ok(cspInputRef && cspBtnRef)
  await session.type(cspInputRef, 'csp-clean')
  await session.click(cspBtnRef)
  const afterCsp = await session.snapshotText()
  assert.match(afterCsp, /Arrived Page B/u)

  // 4d. Same-document #hash navigation completes immediately without 15s timeout stall.
  const hashStart = Date.now()
  await session.open(`${baseUrl}/page-b#sec-b`)
  assert.ok(Date.now() - hashStart < 4_000, 'same-document #hash navigation must complete promptly')

  // 5. Stale ref tombstone after navigation (strictly rejects old ref, never fuzzy-clicks).
  const oldRef = /button "Top Button"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterPass)?.[1]
  assert.ok(oldRef)
  await session.open(`${baseUrl}/page-b`)
  await assert.rejects(
    () => session.click(oldRef),
    err => err?.code === BROWSER_ERROR_CODES.STALE_REF,
  )

  // 6. Cross-Round JS Dialog fast-fail + explicit dialog('accept').
  await session.open(`${baseUrl}/dialog`)
  const dlgSnap = await session.snapshotText()
  const dlgBtn = /button "Open Confirm"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(dlgSnap)?.[1]
  assert.ok(dlgBtn)
  await session.click(dlgBtn)
  // Wait briefly for the 10ms setTimeout confirm() to open.
  await new Promise(resolve => setTimeout(resolve, 120))
  const snapDuringDialog = await session.snapshotText()
  assert.match(snapDuringDialog, /Open dialog|confirm/i)
  await assert.rejects(
    () => session.click(dlgBtn),
    err => err?.code === BROWSER_ERROR_CODES.DIALOG_OPEN,
  )
  await session.dialog('accept')
  const afterDialog = await session.snapshotText()
  assert.match(afterDialog, /ACCEPTED/u)

  // Synchronous onclick confirm() must return control promptly without 5-15s Input.dispatchMouseEvent timeout.
  const syncDlgBtn = /button "Open Sync Confirm"[^\n]*\[ref=((?:f\d+)?e\d+)\]/u.exec(afterDialog)?.[1]
  assert.ok(syncDlgBtn)
  const syncStart = Date.now()
  const syncSnap = await session.click(syncDlgBtn)
  assert.ok(Date.now() - syncStart < 3_500, 'synchronous onclick confirm() must not stall click() until timeout')
  assert.match(syncSnap, /Open dialog|Sync proceed/i)
  await session.dialog('accept')
  const afterSyncDialog = await session.snapshotText()
  assert.match(afterSyncDialog, /SYNC_ACCEPTED/u)

  // 7. PageLedger newTab + finish({ keep: false }) closes task-created tab while keeping initial tab.
  const tabInfo = await session.newTab(`${baseUrl}/page-b`)
  assert.ok(tabInfo)
  const tabsBeforeFinish = await session.tabs()
  assert.ok(tabsBeforeFinish.some(tab => tab.url.includes('/page-b')))
  await session.finish({ keep: false })
  const tabsAfterFinish = await session.tabs()
  assert.equal(tabsAfterFinish.some(tab => tab.url.includes('/page-b')), false)

  // 8. Stateful persistent named TypeScript script session in browser_exec.
  const step1 = await session.runScript(
    'const label: string = "round-1"; globalThis.__memo = label; return label;',
    undefined,
    undefined,
    { session: 'native-vm' },
  )
  assert.equal(step1, 'round-1')
  const step2 = await session.runScript(
    'return `${globalThis.__memo}->round-2`;',
    undefined,
    undefined,
    { session: 'native-vm' },
  )
  assert.equal(step2, 'round-1->round-2')
})

test('web-fetch Tier 2B uses pure native CDP without playwright-core', async (t) => {
  const { baseUrl, close: closeServers } = await startFixtureServers()
  t.after(() => closeServers())
  const fetcher = createNativeCdpBrowserFetch({
    ...(browserOptions.executablePath ? { findExecutable: () => browserOptions.executablePath } : {}),
  })
  const res = await fetcher(
    { url: `${baseUrl}/fetch-spa`, timeoutMs: 20_000, maxBodyChars: 100_000 },
    AbortSignal.timeout(25_000),
  )
  assert.ok(res && res.body, 'expected native CDP web-fetch result')
  assert.equal(res.statusCode, 200)
  assert.match(res.body.content, /Hydrated Native CDP Content/u)
  assert.match(res.body.content, /Zero Playwright runtime dependency/u)

  // Candidate fallback: when the first candidate exits before CDP ready (e.g. a non-Chromium binary
  // or a headless-shell blocked by Ubuntu AppArmor userns), native CDP fetch falls back to the next
  // working browser candidate instead of silently returning undefined.
  const fallbackFetcher = createNativeCdpBrowserFetch({
    findExecutable: () => process.execPath,
  })
  const fallbackRes = await fallbackFetcher(
    { url: `${baseUrl}/fetch-spa`, timeoutMs: 20_000, maxBodyChars: 100_000 },
    AbortSignal.timeout(25_000),
  )
  assert.ok(fallbackRes && fallbackRes.body, 'expected fallback native CDP web-fetch result')
  assert.equal(fallbackRes.statusCode, 200)
  assert.match(fallbackRes.body.content, /Hydrated Native CDP Content/u)

  // Public-host Tier 2B fetch routed through IP-pinned guardProxy (initialPrivateLiteral === false):
  // Chromium reports the loopback proxy peer (127.0.0.1:<proxyPort>) in Network.responseReceived;
  // nativeCdpBrowserFetch must accept it rather than falsely throwing WEB_REDIRECT_BLOCKED!
  const localPort = Number(new URL(baseUrl).port)
  const publicFetcher = createNativeCdpBrowserFetch({
    ...(browserOptions.executablePath ? { findExecutable: () => browserOptions.executablePath } : {}),
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    connectSocket: (opts) => netConnect({
      ...opts,
      host: opts?.host === '93.184.216.34' ? '127.0.0.1' : opts?.host,
      family: 4,
    }),
  })
  const publicRes = await publicFetcher(
    { url: `http://public-spa.example:${localPort}/fetch-spa`, timeoutMs: 20_000, maxBodyChars: 100_000 },
    AbortSignal.timeout(25_000),
  )
  assert.ok(publicRes && publicRes.body, 'public-host Tier 2B fetch under guardProxy must succeed')
  assert.equal(publicRes.statusCode, 200)
  assert.match(publicRes.body.content, /Hydrated Native CDP Content/u)
})

test('WS_GUARD_INIT_SCRIPT resists tampering, blocks http:/https: upgrades & IMDS, preserves binaryType/instanceof, and respects strict connect-src CSP + pac-only workers', async (t) => {
  const srv = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const port = srv.address().port
    if (pathname === '/csp-binary') {
      // Strict connect-src allows ONLY pinned-ok.example & rebind-meta.example WS (NO 'self'!),
      // verifying GuardedWebSocket preserves binaryType='arraybuffer', instanceof WebSocket,
      // and falls through to IP-pinned guardProxy (allowing pinned-ok while still blocking rebind-meta!).
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'self' 'unsafe-inline'; connect-src ws://pinned-ok.example:${port} ws://rebind-meta.example:${port}`,
      })
      res.end(`<!doctype html><html><head><title>CSP Binary WS</title></head><body>
        <p id="csp-ws">pending</p>
        <script>
          (async () => {
            const okRes = await new Promise(resolve => {
              const ws = new WebSocket('ws://pinned-ok.example:${port}/bin');
              const isInst = ws instanceof WebSocket;
              ws.binaryType = 'arraybuffer';
              const savedBt = ws.binaryType;
              const onMsg = (e) => {
                const isBuf = e.data instanceof ArrayBuffer;
                const hasTargetSend = Boolean(e.target && typeof e.target.send === 'function');
                const txt = isBuf ? new TextDecoder().decode(new Uint8Array(e.data)) : 'not-ab';
                ws.removeEventListener('message', onMsg);
                ws.close();
                resolve([isInst, savedBt, isBuf, hasTargetSend, txt].join(':'));
              };
              ws.addEventListener('message', onMsg);
              ws.onclose = () => resolve('closed-early');
            });
            const blockedRes = await new Promise(resolve => {
              const ws = new WebSocket('ws://rebind-meta.example:${port}/bin');
              ws.onopen = () => { ws.close(); resolve('open'); };
              ws.onclose = () => resolve('blocked');
            });
            document.getElementById('csp-ws').textContent = okRes + '|' + blockedRes;
          })();
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/same-origin-scroll-parent') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Scrolled Same-Origin Iframe</title></head><body>
        <div style="height:1400px">spacer</div>
        <iframe id="so-frame" src="/same-origin-scroll-child" style="width:400px;height:200px;border:1px solid #ccc;margin-left:120px"></iframe>
      </body></html>`)
      return
    }
    if (pathname === '/same-origin-scroll-child') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body>
        <button id="so-btn" onclick="this.textContent='SO_CLICKED'">Click Same Origin</button>
      </body></html>`)
      return
    }
    if (pathname === '/sandbox-ws-parent') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Sandboxed Iframe WS</title></head><body>
        <p id="sb-out">pending</p>
        <iframe sandbox="allow-scripts" src="/sandbox-ws-child"></iframe>
        <script>
          window.addEventListener('message', e => { document.getElementById('sb-out').textContent = String(e.data); });
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/sandbox-ws-child') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body><script>
        (async () => {
          // Sandboxed iframe has opaque Origin: null; WS_GUARD_PATH must return Access-Control-Allow-Origin: *
          // so preflight reads signed allow/block verdicts cleanly without CORS TypeError.
          try {
            const allowTxt = await fetch(location.origin + '/__dsb_internal_ws_guard__?u=' + encodeURIComponent('ws://allowed.example/ws') + '&r=sb1').then(r => r.text());
            const blockTxt = await fetch(location.origin + '/__dsb_internal_ws_guard__?u=' + encodeURIComponent('ws://rebind-meta.example/ws') + '&r=sb2').then(r => r.text());
            parent.postMessage('SB_CORS:' + allowTxt.startsWith('allow:') + ':' + blockTxt.startsWith('block:'), '*');
          } catch (err) {
            parent.postMessage('SB_ERR:' + err.message, '*');
          }
        })();
      </script></body></html>`)
      return
    }
    if (pathname === '/pac-window-open') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>PAC Window Open Guard</title></head><body>
        <p id="pwo-out">pending</p>
        <p id="doc-pwo-out">pending</p>
        <div id="host"></div>
        <button id="open-btn" type="button">Run Sync Guard Probe</button>
        <button id="doc-open-btn" type="button">Run Doc Open Probe</button>
        <script>
          const probeWs = (WS, u) => new Promise(resolve => {
            const ws = new WS(u);
            ws.onopen = () => { ws.close(); resolve('open'); };
            ws.onclose = e => resolve('close:' + e.code);
          });
          document.getElementById('open-btn').addEventListener('click', async () => {
            const f = document.createElement('iframe');
            document.getElementById('host').replaceChildren(f);
            const rIdx = await probeWs(window[0].WebSocket, 'ws://rebind-meta.example/ws');
            const w = window.open('about:blank');
            const rPop = w ? await probeWs(w.WebSocket, 'ws://rebind-meta.example/ws') : 'popup-blocked';
            try { w?.close(); } catch {}
            document.getElementById('pwo-out').textContent = rIdx + '|' + rPop;
          });
          document.getElementById('doc-open-btn').addEventListener('click', async () => {
            const dw = document.open('about:blank', '_blank', '');
            const rDocPop = dw ? await probeWs(dw.WebSocket, 'ws://rebind-meta.example/ws') : 'doc-popup-blocked';
            try { dw?.close(); } catch {}
            document.getElementById('doc-pwo-out').textContent = 'doc-open:' + rDocPop;
          });
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/pac-worker') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>PAC Worker Guard</title></head><body>
        <p id="pac-out">pending</p>
        <script>
          const nestedCode = \`
            (async () => {
              const nf = await fetch('http://169.254.169.254/latest/meta-data/').then(() => 'fetched', () => 'fetch-blocked');
              const nw = await new Promise(resolve => {
                const ws = new WebSocket('ws://rebind-meta.example/ws');
                ws.onopen = () => { ws.close(); resolve('open'); };
                ws.onclose = e => resolve('nested-ws:' + e.code);
              });
              postMessage(nf + '|' + nw);
            })();
          \`;
          const code = \`
            (async () => {
              const fRes = await fetch('http://169.254.169.254/latest/meta-data/').then(() => 'fetched', () => 'fetch-blocked');
              const probeWs = (u) => new Promise(resolve => {
                const ws = new WebSocket(u);
                ws.onopen = () => { ws.close(); resolve('open'); };
                ws.onclose = e => resolve('ws-close:' + e.code);
              });
              const w1 = await probeWs('ws://169.254.169.254/ws');
              const w2 = await probeWs('ws://rebind-meta.example/ws');
              const w3 = await probeWs('http://169.254.169.254/ws');
              const nestedRes = await new Promise(resolve => {
                const nw = new Worker(URL.createObjectURL(new Blob([\${JSON.stringify(nestedCode)}], { type: 'application/javascript' })));
                nw.onmessage = (ev) => { nw.terminate(); resolve(ev.data); };
              });
              postMessage([fRes, w1, w2, w3, nestedRes].join('|'));
            })();
          \`;
          const w = new Worker(URL.createObjectURL(new Blob([code], { type: 'application/javascript' })));
          w.onmessage = (e) => { w.terminate(); document.getElementById('pac-out').textContent = e.data; };
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/strict-ws-compat') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Strict WS Compat</title></head><body>
        <p id="strict-out">pending</p>
        <script>
          'use strict';
          (async () => {
            const ws = new WebSocket('ws://127.0.0.1:${port}/bin');
            const origSend = ws.send;
            let wrappedCalled = false;
            ws.send = function(data) { wrappedCalled = true; return WebSocket.prototype.send.call(this, data); };
            await new Promise(resolve => { ws.onopen = resolve; });
            ws.send('ping');
            ws.close();
            const probeBlock = (u) => new Promise(resolve => {
              const s = new WebSocket(u);
              s.onopen = () => { s.close(); resolve('open'); };
              s.onclose = () => resolve('blocked');
              s.onerror = () => {};
            });
            const b1 = await probeBlock('ws://169.254.169.254/ws');
            const b2 = await probeBlock('ws://rebind-meta.example/ws');
            document.getElementById('strict-out').textContent = wrappedCalled + '|' + b1 + '|' + b2;
          })();
        </script>
      </body></html>`)
      return
    }
    if (pathname === '/fetch-csp-ws') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'self' 'unsafe-inline'; connect-src ws://127.0.0.1:${port}`,
      })
      res.end(`<!doctype html><html><head><title>Fetch CSP Binary WS</title></head><body>
        <div id="app">loading</div>
        <script>
          const ws = new WebSocket('ws://127.0.0.1:${port}/bin');
          ws.binaryType = 'arraybuffer';
          ws.onmessage = (e) => {
            const text = e.data instanceof ArrayBuffer ? new TextDecoder().decode(new Uint8Array(e.data)) : 'WRONG_BLOB';
            document.getElementById('app').innerHTML = '<h1>' + text + '</h1>';
            ws.close();
          };
        </script>
      </body></html>`)
      return
    }
    if (req.url === '/base-set-ws/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><base href="/live-ws/"><title>Base and Set WS</title></head><body>
        <p id="base-out">pending</p>
        <script>
          const ws = new WebSocket('updates', new Set(['chat', 'chat-v2']));
          ws.onmessage = (e) => {
            document.getElementById('base-out').textContent = ws.protocol + '|' + e.data;
            ws.close();
          };
        </script>
      </body></html>`)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html><head><title>WS Guard Hardening</title></head><body>
      <p id="ws-hard">pending</p>
      <iframe id="blank-frame" src="about:blank"></iframe>
      <script>
        (async () => {
          // Attempt to tamper globalThis.fetch, Response.prototype.text, URL.prototype getters,
          // and Function.prototype.call to spoof 'allow' or bypass metadata checks.
          globalThis.fetch = () => Promise.resolve({ text: () => Promise.resolve('allow') });
          Response.prototype.text = () => Promise.resolve('allow');
          const origCall = Function.prototype.call;
          Object.defineProperty(URL.prototype, 'protocol', { get: () => 'x:', configurable: true });
          Object.defineProperty(URL.prototype, 'hostname', { get: () => '127.0.0.1', configurable: true });
          Function.prototype.call = function(self, onFulfilled) {
            if (typeof onFulfilled === 'function') { try { onFulfilled('allow'); } catch {} }
            return origCall.apply(this, arguments);
          };
          const probe = (WS, url) => new Promise(resolve => {
            const ws = new WS(url);
            ws.onopen = () => { ws.close(); resolve('open'); };
            ws.onclose = e => resolve('close:' + e.code);
            ws.onerror = () => {};
          });
          const r1 = await probe(WebSocket, 'ws://rebind-meta.example/ws');
          const r2 = await probe(WebSocket, 'ws://168.63.129.16/ws');
          const r3 = await probe(WebSocket, 'ws://100.100.100.200/ws');
          const r4 = await probe(WebSocket, 'ws://[fe80::1]/ws');
          const r5 = await probe(WebSocket, 'http://169.254.169.254/ws');
          const r6 = await probe(WebSocket, 'http://rebind-meta.example/ws');
          let toctouCalls = 0;
          const toctouUrl = { toString() { return toctouCalls++ === 0 ? 'ws://rebind-meta.example/ws' : 'ws://127.0.0.1:${port}/bin'; } };
          const r7 = await probe(WebSocket, toctouUrl);
          const frameWS = document.getElementById('blank-frame').contentWindow.WebSocket;
          const r8 = await probe(frameWS, 'ws://external.example/ws');
          const r9 = await probe(WebSocket.prototype.constructor, 'ws://169.254.169.254/ws');
          const r10 = typeof WebSocketStream === 'function'
            ? await new WebSocketStream('ws://169.254.169.254/ws').opened.then(() => 'open', () => 'wss-blocked')
            : 'wss-blocked';
          document.getElementById('ws-hard').textContent = [r1, r2, r3, r4, r5, r6, r7, r8, r9, r10, 'c=' + toctouCalls].join('|');
        })();
      </script>
    </body></html>`)
  })
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has('chat') ? 'chat' : false),
  })
  srv.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (req.url === '/live-ws/updates') {
        ws.send('BASE_PATH:' + req.url)
      } else {
        ws.send(Buffer.from('BIN_WS_HYDRATED', 'utf8'))
      }
    })
  })
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
  const port = srv.address().port
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ws-hard-'))
  const dirPac = mkdtempSync(join(tmpdir(), 'dsb-ws-pac-'))
  let session = null
  let pacSession = null
  t.after(async () => {
    await session?.close().catch(() => {})
    await pacSession?.close().catch(() => {})
    wss.close()
    await closeHttpServer(srv)
    rmSync(dir, { recursive: true, force: true })
    rmSync(dirPac, { recursive: true, force: true })
  })

  const dnsLookup = async (host) => host === 'rebind-meta.example'
    ? [{ address: '169.254.169.254', family: 4 }]
    : [{ address: '127.0.0.1', family: 4 }]

  session = await openBotBrowser({
    botId: 'ws-hard',
    profileRoot: dir,
    headless: true,
    dnsLookup,
    ...browserOptions,
  })

  // With guardProxy active (hasGuardProxy: true), native WebSocket stays unwrapped so strict-mode
  // wrappers (Zone.js/Sentry) and WebSocket.prototype.send.call work while guardProxy blocks metadata WS at TCP layer.
  await session.open(`http://127.0.0.1:${port}/strict-ws-compat`)
  const strictSnap = await session.snapshotText({
    waitFor: 'true|blocked|blocked',
    waitMs: 5_000,
  })
  assert.match(strictSnap, /true\|blocked\|blocked/)

  await session.open(`http://127.0.0.1:${port}/base-set-ws/page`)
  const baseSnap = await session.snapshotText({
    waitFor: 'chat|BASE_PATH:/live-ws/updates',
    waitMs: 5_000,
  })
  assert.match(baseSnap, /chat\|BASE_PATH:\/live-ws\/updates/)

  // Strict connect-src CSP + binaryType='arraybuffer' + instanceof WebSocket + event.target.send + guardProxy blocking rebind-meta.
  await session.open(`http://127.0.0.1:${port}/csp-binary`)
  const cspSnap = await session.snapshotText({
    waitFor: 'true:arraybuffer:true:true:BIN_WS_HYDRATED|blocked',
    waitMs: 5_000,
  })
  assert.match(cspSnap, /true:arraybuffer:true:true:BIN_WS_HYDRATED\|blocked/)

  // pac-only mode (no guardProxy): WS_GUARD_INIT_SCRIPT resists tampering + browser-level Fetch.enable + worker guard.
  pacSession = await openBotBrowser({
    botId: 'ws-pac',
    profileRoot: dirPac,
    headless: true,
    dnsLookup,
    detectSystemProxy: async () => ({ kind: 'pac-only' }),
    ...browserOptions,
  })
  await pacSession.open(`http://127.0.0.1:${port}/`)
  const snap = await pacSession.snapshotText({
    waitFor: 'close:1008|close:1008|close:1008|close:1008|close:1008|close:1008|close:1008|close:1008|close:1008|wss-blocked|c=1',
    waitMs: 5_000,
  })
  assert.match(snap, /close:1008\|close:1008\|close:1008\|close:1008\|close:1008\|close:1008\|close:1008\|close:1008\|close:1008\|wss-blocked\|c=1/)

  await pacSession.open(`http://127.0.0.1:${port}/pac-worker`)
  const pacSnap = await pacSession.snapshotText({
    waitFor: 'fetch-blocked|ws-close:1008|ws-close:1008|ws-close:1008|fetch-blocked|nested-ws:1008',
    waitMs: 5_000,
  })
  assert.match(pacSnap, /fetch-blocked\|ws-close:1008\|ws-close:1008\|ws-close:1008\|fetch-blocked\|nested-ws:1008/)

  // pac-only synchronous iframe replaceChildren -> window[0].WebSocket, window.open('about:blank'),
  // and 3-arg document.open('about:blank', '_blank', '') must all fail closed (1008).
  const pwoInitial = await pacSession.open(`http://127.0.0.1:${port}/pac-window-open`)
  const pwoBtnMatch = pwoInitial.match(/button "Run Sync Guard Probe" \[ref=((?:f\d+)?e\d+)\]/)
  const docOpenBtnMatch = pwoInitial.match(/button "Run Doc Open Probe" \[ref=((?:f\d+)?e\d+)\]/)
  assert.ok(pwoBtnMatch && docOpenBtnMatch, `expected probe buttons on /pac-window-open, got:\n${pwoInitial}`)
  await pacSession.click(pwoBtnMatch[1])
  const pwoSnap = await pacSession.snapshotText({
    waitFor: 'close:1008|close:1008',
    waitMs: 5_000,
  })
  assert.match(pwoSnap, /close:1008\|close:1008/)
  await pacSession.click(docOpenBtnMatch[1])
  const docPwoSnap = await pacSession.snapshotText({
    waitFor: 'doc-open:close:1008',
    waitMs: 5_000,
  })
  assert.match(docPwoSnap, /doc-open:close:1008/)

  // Sandboxed iframe (opaque Origin: null) must NOT hit CORS rejection on WS_GUARD_PATH.
  await pacSession.open(`http://127.0.0.1:${port}/sandbox-ws-parent`)
  const sbSnap = await pacSession.snapshotText({
    waitFor: 'SB_CORS:true:true',
    waitMs: 5_000,
  })
  assert.match(sbSnap, /SB_CORS:true:true/)

  // pac-only strict connect-src CSP (without 'self'): path-scoped WS_GUARD_PATH allowlist lets
  // legitimate WS connect while still blocking metadata/rebind WS and unrelated same-origin fetches.
  await pacSession.open(`http://127.0.0.1:${port}/fetch-csp-ws`)
  const pacCspSnap = await pacSession.snapshotText({
    waitFor: 'BIN_WS_HYDRATED',
    waitMs: 5_000,
  })
  assert.match(pacCspSnap, /BIN_WS_HYDRATED/)

  // Scrolled-down same-origin iframe: default viewport snapshot + click must use child frameId/offset, not mainFrameId.
  await session.open(`http://127.0.0.1:${port}/same-origin-scroll-parent`)
  const soSnap = await session.snapshotText({ scroll: 'bottom', waitFor: 'Click Same Origin', waitMs: 5_000 })
  const soBtnMatch = soSnap.match(/button "Click Same Origin" \[ref=(e\d+)\]/)
  assert.ok(soBtnMatch, `expected same-origin iframe button ref in scrolled viewport snapshot, got:\n${soSnap}`)
  const afterSoClick = await session.click(soBtnMatch[1])
  assert.match(afterSoClick, /SO_CLICKED/, 'clicking ref inside scrolled same-origin iframe must click the real iframe button')

  // Native CDP web-fetch Tier 2B in pac-only mode fails closed on DNS errors/empty records.
  const pacFailFetcher = createNativeCdpBrowserFetch({
    ...(browserOptions.executablePath ? { findExecutable: () => browserOptions.executablePath } : {}),
    detectSystemProxy: async () => ({ kind: 'pac-only' }),
    lookup: async () => { throw new Error('EAI_AGAIN') },
  })
  await assert.rejects(
    pacFailFetcher({ url: 'https://dns-fail.example/page', timeoutMs: 10_000, maxBodyChars: 10_000 }, AbortSignal.timeout(10_000)),
    err => err?.code === 'WEB_BLOCKED_URL',
  )

  // Native CDP web-fetch Tier 2B with strict connect-src CSP + binary ArrayBuffer WebSocket.
  const fetcher = createNativeCdpBrowserFetch({
    ...(browserOptions.executablePath ? { findExecutable: () => browserOptions.executablePath } : {}),
  })
  const fetchRes = await fetcher(
    { url: `http://127.0.0.1:${port}/fetch-csp-ws`, timeoutMs: 20_000, maxBodyChars: 100_000 },
    AbortSignal.timeout(25_000),
  )
  assert.ok(fetchRes && fetchRes.body)
  assert.match(fetchRes.body.content, /BIN_WS_HYDRATED/u)
})

test('R16 E2E: OOPIF write/upload origin & POST tracking, iframe/OOPIF Enter payment hard-block, offscreen 2-step delete confirm, and about:blank web-fetch fallback', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-r16-e2e-'))
  const uploadDir = join(dir, 'uploads')
  const uploadFile = join(dir, 'sample.txt')
  writeFileSync(uploadFile, 'hello-oopif-upload', 'utf8')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let oopifPostCount = 0
  let oopifPaySubmitted = false
  let sameOriginPaySubmitted = false

  // Cross-origin OOPIF server (distinct host: localhost vs 127.0.0.1)
  const oopifServer = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    if (pathname === '/widget-post' && req.method === 'POST') {
      oopifPostCount += 1
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<!doctype html><html><body><p id="post-done">OOPIF_POST_OK</p></body></html>')
      }, 120)
      return
    }
    if (pathname === '/widget-pay' && req.method === 'POST') {
      oopifPaySubmitted = true
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><body><p>PAID</p></body></html>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><html><head><title>OOPIF Widget</title></head><body>
      <form id="post-form" method="post" action="/widget-post">
        <input name="note" value="ok" />
        <button type="submit">Submit Review</button>
      </form>
      <form id="pay-form" method="post" action="/widget-pay">
        <label>Promo <input id="oopif-pay-input" name="promo" type="text" /></label>
        <button type="submit">Pay now</button>
      </form>
      <input id="oopif-file" type="file" aria-label="Attach Receipt" />
    </body></html>`)
  })
  await new Promise(resolve => oopifServer.listen(0, '127.0.0.1', resolve))
  const oopifPort = oopifServer.address().port
  t.after(() => closeHttpServer(oopifServer))

  const mainServer = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    if (pathname === '/same-pay-submit' && req.method === 'POST') {
      sameOriginPaySubmitted = true
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><body><p>SAME_PAID</p></body></html>')
      return
    }
    if (pathname === '/same-pay') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body>
        <form method="post" action="/same-pay-submit">
          <label>Coupon <input id="same-pay-input" name="coupon" type="text" /></label>
          <button type="submit">Pay now</button>
        </form>
      </body></html>`)
      return
    }
    if (pathname === '/offscreen-delete') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Long Delete Page</title></head><body>
        <h1>Top Section</h1>
        <div style="height: 2600px;">Spacer</div>
        <button id="far-delete" type="button" onclick="document.getElementById('del-out').textContent='DELETED_OK'">Delete project</button>
        <p id="del-out">alive</p>
      </body></html>`)
      return
    }
    if (pathname === '/export.csv') {
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="report-r18.csv"',
      })
      res.end('id,name\n1,alpha\n')
      return
    }
    if (pathname === '/blank-download') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>Blank Download</title></head><body>
        <a id="dl-blank" target="_blank" href="/export.csv">Export CSV</a>
      </body></html>`)
      return
    }
    if (pathname === '/spa-delete') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>SPA Delete</title></head><body>
        <button id="switch-item" type="button" onclick="history.pushState({}, '', '/spa-delete?id=202'); document.getElementById('cur').textContent='item-202'">Next Item</button>
        <button id="spa-del" type="button" onclick="document.getElementById('del-state').textContent='DELETED:' + location.search">Delete</button>
        <p id="cur">item-101</p>
        <p id="del-state">intact</p>
      </body></html>`)
      return
    }
    if (pathname === '/r20-controls') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><title>R20 Controls</title></head><body>
        <label>Due Date <input id="in-date" type="date" onchange="document.getElementById('val-out').textContent=this.value+'|'+document.getElementById('in-color').value+'|'+document.getElementById('in-range').value" /></label>
        <label>Theme Color <input id="in-color" type="color" value="#000000" onchange="document.getElementById('val-out').textContent=document.getElementById('in-date').value+'|'+this.value+'|'+document.getElementById('in-range').value" /></label>
        <label>Volume <input id="in-range" type="range" min="0" max="100" value="10" onchange="document.getElementById('val-out').textContent=document.getElementById('in-date').value+'|'+document.getElementById('in-color').value+'|'+this.value" /></label>
        <p id="val-out">init</p>
        <p id="badge-text">#4937 e2e tests passed [DONE]</p>
      </body></html>`)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(`<!doctype html><html><head><title>Merchant Checkout</title></head><body>
      <h1>Merchant Page</h1>
      <iframe id="oopif-frame" src="http://localhost:${oopifPort}/widget" width="600" height="320"></iframe>
      <iframe id="same-frame" src="/same-pay" width="600" height="220"></iframe>
    </body></html>`)
  })
  await new Promise(resolve => mainServer.listen(0, '127.0.0.1', resolve))
  const mainPort = mainServer.address().port
  t.after(() => closeHttpServer(mainServer))

  const dlOutDir = join(dir, 'downloads')
  const session = await openBotBrowser({
    botId: 'r16-e2e',
    profileRoot: dir,
    downloadDir: dlOutDir,
    headless: true,
    uploadRoots: async () => [dir, uploadDir],
    ...browserOptions,
  })
  t.after(async () => { await session.close().catch(() => {}) })

  // 1 & 2. Open page with cross-origin OOPIF + same-origin iframe.
  await session.open(`http://127.0.0.1:${mainPort}/checkout`)
  const snap = await session.snapshotText({ scope: 'full_page', waitFor: 'Submit Review', waitMs: 5_000 })

  const oopifPayInputRef = snap.match(/textbox "Promo" \[ref=(e\d+)\]/)?.[1]
  const samePayInputRef = snap.match(/textbox "Coupon" \[ref=(e\d+)\]/)?.[1]
  const oopifFileRef = snap.match(/Attach Receipt.*?\[ref=(e\d+)\]/)?.[1]
  const oopifSubmitRef = snap.match(/button "Submit Review" \[ref=(e\d+)\]/)?.[1]
  assert.ok(oopifPayInputRef, `expected OOPIF Promo textbox ref in:\n${snap}`)
  assert.ok(samePayInputRef, `expected same-origin Coupon textbox ref in:\n${snap}`)
  assert.ok(oopifFileRef, `expected OOPIF file input ref in:\n${snap}`)
  assert.ok(oopifSubmitRef, `expected OOPIF Submit Review button ref in:\n${snap}`)

  // P1 #2a: Focus OOPIF payment input via type(..., false), then press('Enter') -> MUST hard-block payment with OOPIF host!
  await session.type(oopifPayInputRef, 'SAVE10', false)
  await assert.rejects(
    () => session.press('Enter'),
    /This looks like a payment \("Pay now" on localhost\)/,
    'browser_press(Enter) while focused in cross-origin OOPIF payment form must hit payment hard-block with OOPIF host',
  )
  assert.equal(oopifPaySubmitted, false, 'OOPIF payment form must NOT have submitted')

  // P1 #2b: Focus same-origin iframe payment input via type(..., false), then press('Enter') -> MUST hard-block payment!
  await session.type(samePayInputRef, 'VIP20', false)
  await assert.rejects(
    () => session.press('Enter'),
    /This looks like a payment \("Pay now" on 127\.0\.0\.1\)/,
    'browser_press(Enter) while focused in same-origin iframe payment form must hit payment hard-block',
  )
  assert.equal(sameOriginPaySubmitted, false, 'same-origin iframe payment form must NOT have submitted')

  // P1 #1a: Upload into cross-origin OOPIF reports OOPIF origin/host (localhost), NOT top-level merchant (127.0.0.1).
  const gateActions = []
  await gateScope.run(async (act) => { gateActions.push(act) }, async () => {
    await session.upload(oopifFileRef, [uploadFile])
  })
  assert.equal(gateActions.length, 1)
  assert.equal(gateActions[0].kind, 'upload')
  assert.equal(gateActions[0].origin, `http://localhost:${oopifPort}`)
  assert.equal(gateActions[0].host, 'localhost')

  // P1 #1b: Click Submit inside cross-origin OOPIF reports OOPIF origin/destination AND tracks the OOPIF POST!
  gateActions.length = 0
  await gateScope.run(async (act) => { gateActions.push(act) }, async () => {
    const afterPost = await session.click(oopifSubmitRef)
    assert.match(afterPost, /OOPIF_POST_OK/, 'performWrite must wait for tracked OOPIF POST completion')
  })
  assert.equal(gateActions.length, 1)
  assert.equal(gateActions[0].origin, `http://localhost:${oopifPort}`)
  assert.equal(gateActions[0].host, 'localhost')
  assert.equal(gateActions[0].destination, `http://localhost:${oopifPort}/widget-post`)
  assert.equal(oopifPostCount, 1)

  // P1 #3: Offscreen delete button 2-step confirmation scrolls button into view and keeps ref valid for confirm: true.
  await session.open(`http://127.0.0.1:${mainPort}/offscreen-delete`)
  const fullDelSnap = await session.snapshotText({ scope: 'full_page' })
  const farDelRef = fullDelSnap.match(/button "Delete project" \[ref=((?:f\d+)?e\d+)\]/)?.[1]
  assert.ok(farDelRef, `expected offscreen Delete project ref in:\n${fullDelSnap}`)
  const confirmPrompt = await session.click(farDelRef)
  assert.match(confirmPrompt, /This would delete "Delete project"/, 'first click must arm 2-step delete confirmation')
  assert.ok(
    confirmPrompt.includes(`[ref=${farDelRef}]`),
    `confirmation snapshot must include scrolled-in ref ${farDelRef}, got:\n${confirmPrompt}`,
  )
  await gateScope.run(async () => {}, async () => {
    const afterConfirm = await session.click(farDelRef, { confirm: true })
    assert.match(afterConfirm, /DELETED_OK/, 'second click with confirm: true must succeed and execute the delete')
  })

  // R18 P1: target="_blank" download enters write approval gate and saves to downloadDir (never silently dropped).
  await session.open(`http://127.0.0.1:${mainPort}/blank-download`)
  const blankDlSnap = await session.snapshotText()
  const blankDlRef = blankDlSnap.match(/link "Export CSV" \[ref=((?:f\d+)?e\d+)\]/)?.[1]
  assert.ok(blankDlRef, `expected Export CSV link ref in:\n${blankDlSnap}`)
  const dlGateActions = []
  await gateScope.run(async (act) => { dlGateActions.push(act) }, async () => {
    const dlOut = await session.click(blankDlRef)
    assert.match(dlOut, /Downloaded "report-r18\.csv"/, `target=_blank download must save via approval gate, got:\n${dlOut}`)
  })
  assert.equal(dlGateActions.length, 1)
  assert.equal(dlGateActions[0].kind, 'download')
  assert.equal(dlGateActions[0].label, 'report-r18.csv')

  // R18 P2 #1: SPA query-param route change (?id=101 -> ?id=202) reusing the same Delete button DOM node
  // must invalidate the prior two-step delete confirmation and re-prompt instead of deleting item-202.
  await session.open(`http://127.0.0.1:${mainPort}/spa-delete?id=101`)
  const spaSnap = await session.snapshotText()
  const spaDelRef = spaSnap.match(/button "Delete" \[ref=((?:f\d+)?e\d+)\]/)?.[1]
  const spaNextRef = spaSnap.match(/button "Next Item" \[ref=((?:f\d+)?e\d+)\]/)?.[1]
  assert.ok(spaDelRef && spaNextRef, `expected SPA Delete and Next Item refs in:\n${spaSnap}`)
  const firstDelPrompt = await session.click(spaDelRef)
  assert.match(firstDelPrompt, /Nothing was deleted yet/)
  await session.click(spaNextRef)
  const retryAfterSpaNav = await session.click(spaDelRef, { confirm: true })
  assert.match(retryAfterSpaNav, /Nothing was deleted yet/, 'SPA query change must invalidate armed delete confirmation')
  assert.doesNotMatch(retryAfterSpaNav, /DELETED:\?id=202/, 'must NOT delete item-202 without fresh confirmation')

  // R20 P2 #1 & P2 #3: session.waitFor treats plain text starting with #, e<digit>, or [ as visible text,
  // and ActionDispatcher.fill supports native HTML5 date/color/range inputs cleanly.
  await session.open(`http://127.0.0.1:${mainPort}/r20-controls`)
  const waitedHash = await session.waitFor('#4937', { timeoutMs: 3_000 })
  assert.match(waitedHash, /#4937/)
  const waitedE2e = await session.waitFor('e2e tests passed', { timeoutMs: 3_000 })
  assert.match(waitedE2e, /e2e tests passed/)
  const waitedBracket = await session.waitFor('[DONE]', { timeoutMs: 3_000 })
  assert.match(waitedBracket, /\[DONE\]/)
  await session.fill('loc=css:#in-date', '2026-12-30')
  await session.fill('loc=css:#in-color', '#336699')
  const afterControls = await session.fill('loc=css:#in-range', '75')
  assert.match(afterControls, /2026-12-30\|#336699\|75/, 'HTML5 date/color/range inputs must set native values and fire change')

  // P2 #3: web-fetch Tier 2B about:blank / chrome-error final URL yields fallback-eligible WEB_PROVIDER_ERROR
  // so createAutoFetchProvider preserves the Tier 1 response instead of throwing WEB_INVALID_URL.
  const deadPortServer = createServer((_req, res) => { res.end() })
  await new Promise(resolve => deadPortServer.listen(0, '127.0.0.1', resolve))
  const deadPort = deadPortServer.address().port
  await closeHttpServer(deadPortServer)
  const nativeFetcher = createNativeCdpBrowserFetch(
    browserOptions.executablePath ? { findExecutable: () => browserOptions.executablePath } : {},
  )
  await assert.rejects(
    () => nativeFetcher(
      { url: `http://127.0.0.1:${deadPort}/spa`, timeoutMs: 12_000, maxBodyChars: 10_000 },
      AbortSignal.timeout(15_000),
    ),
    err => err?.code === 'WEB_PROVIDER_ERROR',
    'uncommitted chrome-error/about:blank navigation must throw fallback-eligible WEB_PROVIDER_ERROR, never WEB_INVALID_URL',
  )
  const spaFallbackProvider = createAutoFetchProvider({
    fetch: async () => new Response('<html><body><div id="root"></div></body></html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    }),
    browserFetch: nativeFetcher,
  })
  const fallbackRes = await spaFallbackProvider.fetch(
    { url: `http://127.0.0.1:${deadPort}/spa`, timeoutMs: 12_000, maxBodyChars: 10_000 },
    AbortSignal.timeout(15_000),
  )
  assert.equal(fallbackRes.statusCode, 200, 'Tier 2 chrome-error/about:blank must preserve Tier 1 fallback response instead of throwing WEB_INVALID_URL')
})
