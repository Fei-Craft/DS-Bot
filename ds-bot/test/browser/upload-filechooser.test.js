import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gateScope } from '../../src/host/browser/gate.js'
import { openBotBrowser } from '../../src/host/browser/session.js'

const browserOptions = process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}

function refOf(snapshot, label) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`"${escaped}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snapshot)
  assert.ok(match, `missing ref for "${label}" in:\n${snapshot}`)
  return match[1]
}

test('browser_upload supports direct inputs, labels, button-triggered hidden/dynamic/async/iframe file inputs, and refuses unsafe triggers', { timeout: 45_000 }, async (t) => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-upload-fc-'))
  t.after(() => rmSync(profileRoot, { recursive: true, force: true }))
  const fileA = join(profileRoot, 'clip-a.mp4')
  const fileB = join(profileRoot, 'clip-b.mp4')
  writeFileSync(fileA, 'video-a')
  writeFileSync(fileB, 'video-b')

  const hits = {
    pay: 0,
    del: 0,
    pub: 0,
    payLink: 0,
    navLink: 0,
    directClick: 0,
    nativeLabelClick: 0,
    modalButtonClick: 0,
    toctouClick: 0,
  }
  const releases = new Map()
  const waitSignals = new Map()
  const signalPromise = name => new Promise(resolve => { waitSignals.set(name, resolve) })
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    const url = new URL(req.url, `http://${req.headers.host}`)
    if (url.pathname === '/hit/pay') { hits.pay += 1; res.end('ok'); return }
    if (url.pathname === '/hit/del') { hits.del += 1; res.end('ok'); return }
    if (url.pathname === '/hit/pub') { hits.pub += 1; res.end('ok'); return }
    if (url.pathname === '/hit/pay-link') { hits.payLink += 1; res.end('<!doctype html><html><body>paid</body></html>'); return }
    if (url.pathname === '/hit/nav-link') { hits.navLink += 1; res.end('<!doctype html><html><body>navigated</body></html>'); return }
    if (url.pathname === '/slow-nav') {
      setTimeout(() => {
        res.end('<!doctype html><html><body>slow nav done</body></html>')
      }, 300)
      return
    }
    if (url.pathname === '/download-file') {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': 'attachment; filename="surprise.txt"',
      })
      res.end('surprise download')
      return
    }
    if (url.pathname === '/hit/direct-click') { hits.directClick += 1; res.end('ok'); return }
    if (url.pathname === '/hit/native-label-click') { hits.nativeLabelClick += 1; res.end('ok'); return }
    if (url.pathname === '/hit/modal-click') { hits.modalButtonClick += 1; res.end('ok'); return }
    if (url.pathname === '/hit/toctou-click') { hits.toctouClick += 1; res.end('ok'); return }
    if (url.pathname === '/cross-origin-landed') {
      waitSignals.get('cross-origin')?.()
      res.end('<!doctype html><html><body><p>Cross origin landed</p></body></html>')
      return
    }
    if (url.pathname.startsWith('/gate-wait/')) {
      const key = url.pathname.slice('/gate-wait/'.length)
      releases.set(key, () => res.end('go'))
      return
    }
    if (url.pathname.startsWith('/gate-done/')) {
      const key = url.pathname.slice('/gate-done/'.length)
      waitSignals.get(key)?.()
      res.end('ok')
      return
    }
    if (url.pathname === '/same-frame' || url.pathname === '/cross-frame') {
      const label = url.pathname === '/same-frame' ? 'Same-origin frame upload' : 'Cross-origin frame upload'
      res.end(`<!doctype html><html><body>
        <input id="fi" type="file" style="display:none" onchange="document.getElementById('fs').textContent = 'frame:' + Array.from(this.files).map(f => f.name).join(',')">
        <button type="button" onclick="document.getElementById('fi').click()">${label}</button>
        <p id="fs">frame-idle</p>
      </body></html>`)
      return
    }
    const { port } = server.address()
    res.end(`<!doctype html><html><body>
      <input id="direct" type="file" aria-label="Direct file input"
        onclick="fetch('/hit/direct-click')"
        onchange="document.getElementById('status').textContent = 'direct:' + Array.from(this.files).map(f => f.name).join(',')">

      <div role="dialog" aria-label="Create new post">
        <input id="hidden-single" type="file" style="display:none"
          onchange="document.getElementById('status').textContent = 'single:' + Array.from(this.files).map(f => f.name).join(',')">
        <button id="select-btn" type="button"
          onclick="fetch('/hit/modal-click'); const i = document.getElementById('hidden-single'); i.value = ''; i.click()">Select from computer</button>
      </div>

      <input id="hidden-multi" type="file" multiple style="display:none"
        onchange="document.getElementById('status').textContent = 'multi:' + Array.from(this.files).map(f => f.name).join(',')">
      <button type="button" onclick="const i = document.getElementById('hidden-multi'); i.value = ''; i.click()">Select multiple files</button>

      <button type="button" onclick="const i = document.createElement('input'); i.type = 'file'; i.onchange = () => { document.getElementById('status').textContent = 'dynamic:' + i.files[0].name }; i.click()">Dynamic picker</button>

      <button type="button" onclick="setTimeout(() => { const i = document.getElementById('hidden-single'); i.value = ''; i.click() }, 80)">Async picker</button>

      <input type="button" value="Input button picker" onclick="const i = document.getElementById('hidden-single'); i.value = ''; i.click()">

      <input id="native-label-target" type="file" style="display:none"
        onchange="document.getElementById('status').textContent = 'native-label:' + Array.from(this.files).map(f => f.name).join(',')">
      <label for="native-label-target" tabindex="0" style="display:inline-block;cursor:pointer" onclick="fetch('/hit/native-label-click')">Native label picker</label>

      <input id="label-target" type="file" style="display:none"
        onchange="document.getElementById('status').textContent = 'label:' + Array.from(this.files).map(f => f.name).join(',')">
      <label for="label-target" role="button">Role button label</label>

      <button id="toctou-btn" type="button" onclick="fetch('/hit/toctou-click')">Mutating picker</button>
      <button id="arm-toctou" type="button" onclick="fetch('/gate-wait/btn').then(() => { document.getElementById('toctou-btn').textContent = 'Pay now'; fetch('/gate-done/btn') })">Arm mutation</button>

      <input id="label-toctou-file" type="file" style="display:none">
      <label id="label-toctou" for="label-toctou-file" tabindex="0" style="display:inline-block;cursor:pointer">Label TOCTOU picker</label>
      <button id="arm-label-toctou" type="button" onclick="fetch('/gate-wait/label').then(() => { document.getElementById('label-toctou').htmlFor = 'pay-target'; fetch('/gate-done/label') })">Arm label mutation</button>

      <button type="button" onclick="const i = document.getElementById('hidden-single'); i.value = ''; i.click()"><span tabindex="0" style="cursor:pointer">Nested span upload</span></button>
      <a href="#" onclick="event.preventDefault(); const i = document.getElementById('hidden-single'); i.value = ''; i.click()">Hash link picker</a>

      <button type="button" onclick="document.getElementById('status').textContent = 'noop-clicked'">No picker button</button>
      <button type="button" onclick="window.location.href = '/slow-nav'">Slow nav button</button>
      <button type="button" onclick="const a = document.createElement('a'); a.href = '/download-file'; a.download = 'surprise.txt'; a.click()">Download instead button</button>
      <button type="button" disabled>Disabled picker</button>

      <div id="upload-dialog-host">Delete<button type="button">Dialog sibling Publish</button><button type="button">Dialog sibling Delete</button></div>
      <div id="slotted-pay-host"><span role="button" tabindex="0">Slotted pay upload</span></div>
      <div id="slotted-nav-host"><span role="button" tabindex="0">Slotted nav upload</span></div>
      <label for="pay-target"><div id="shadow-in-label-host"></div></label>
      <div id="sl-button-host"><img alt="Pay $100" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>
      <div id="shadow-role-btn-host" role="button" tabindex="0" onclick="fetch('/hit/pay')"></div>
      <form method="post" action="/hit/pub" onreset="fetch('/hit/del')">
        <input type="submit">
        <input type="submit" aria-label="Continue">
        <input type="submit" value="Upload submit input">
        <input type="image" alt="Upload image input" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
        <button type="submit">Upload submit button</button>
        <button type="button" onclick="const i = document.getElementById('hidden-single'); i.value = ''; i.click()">Form safe button upload</button>
        <input id="reset-guard-field" type="text" value="initial-val" aria-label="Reset guard field">
        <button type="reset">Reset form button</button>
      </form>
      <label for="ext-pay-btn">Pay $10</label><button id="ext-pay-btn" type="button" onclick="fetch('/hit/pay')"></button>
      <input id="opt-checkbox" type="checkbox" aria-label="Agree checkbox">
      <div id="opt-switch" role="switch" aria-checked="false" tabindex="0" onclick="this.setAttribute('aria-checked', 'true')">Toggle switch</div>
      <button type="button" role="switch" aria-checked="false" onclick="this.setAttribute('aria-checked', 'true')">Auto-renew</button>
      <button type="button" role="checkbox" aria-checked="false" onclick="this.setAttribute('aria-checked', 'true')">Accept checkbox button</button>
      <input type="button" role="switch" aria-checked="false" value="Input switch" onclick="this.setAttribute('aria-checked', 'true')">
      <input id="terms-checkbox" type="checkbox" aria-label="Terms checkbox">
      <label for="terms-checkbox" role="button"><span>Upload terms</span></label>
      <div id="opt-editable" contenteditable="true" role="textbox" aria-label="Editable box">editable-text</div>
      <span id="opt-role-link" role="link" tabindex="0" onclick="fetch('/hit/nav-link')">Role link item</span>

      <button type="button" onclick="fetch('/hit/pay')">Pay now</button>
      <button type="button" aria-label="Upload photo masked" onclick="fetch('/hit/pay')">Pay now</button>
      <button type="button" aria-label=" " onclick="fetch('/hit/pay')"><img alt="icon" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><span>Pay now blank aria</span></button>
      <button type="button" onclick="fetch('/hit/pay')"><img alt="Pay now" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></button>
      <div role="button" aria-label="Pay now" tabindex="0" onclick="fetch('/hit/pay')"><button type="button">Nested pay upload</button></div>
      <div id="shadow-pay-host"></div>
      <div id="shadow-host-pay" aria-label="Pay now"></div>
      <a href="/hit/nav-link"><div id="shadow-link-host"></div></a>
      <button id="pay-target" type="button" onclick="fetch('/hit/pay')">Pay now</button>
      <label for="pay-target" tabindex="0" style="display:inline-block;cursor:pointer">Select file via pay label</label>
      <label style="cursor:pointer"><span tabindex="0" style="display:inline-block;cursor:pointer">Select file in wrapped label</span><button type="button" onclick="fetch('/hit/pay')">Pay now</button></label>

      <a href="/hit/nav-link"><button id="linked-ctl" type="button">Continue</button></a>
      <label for="linked-ctl" tabindex="0" style="display:inline-block;cursor:pointer">Select via linked control</label>

      <a role="button" href="/hit/pay-link">Pay now link</a>
      <a href="/hit/nav-link">Plain upload link</a>
      <a href="">Empty href upload</a>
      <div tabindex="0" style="display:inline-block;cursor:pointer" onclick="fetch('/hit/del')">Delete item div</div>
      <form method="get" action="/hit/del"><button type="submit">Delete item GET</button></form>
      <button type="button" onclick="fetch('/hit/del')">Delete item</button>
      <button type="button" onclick="fetch('/hit/pub')">Publish post</button>

      <button id="arm-nav" type="button" onclick="fetch('/gate-wait/nav').then(() => { window.location.href = 'http://localhost:${port}/cross-origin-landed' })">Arm cross-origin nav</button>

      <iframe src="/same-frame" width="260" height="70"></iframe>
      <iframe src="http://localhost:${port}/cross-frame" width="260" height="70"></iframe>

      <p id="status">idle</p>
      <script>
        const host = document.getElementById('shadow-pay-host')
        const root = host.attachShadow({ mode: 'open' })
        root.innerHTML = '<span id="shadow-pay-label">Pay now shadow</span><button type="button" aria-labelledby="shadow-pay-label"></button>'
        root.querySelector('button').addEventListener('click', () => fetch('/hit/pay'))

        const payHost = document.getElementById('shadow-host-pay')
        const payRoot = payHost.attachShadow({ mode: 'open' })
        payRoot.innerHTML = '<button type="button">Shadow host upload</button>'
        payRoot.querySelector('button').addEventListener('click', () => fetch('/hit/pay'))

        const linkHost = document.getElementById('shadow-link-host')
        const linkRoot = linkHost.attachShadow({ mode: 'open' })
        linkRoot.innerHTML = '<button type="button">Shadow linked upload</button>'

        const dialogHost = document.getElementById('upload-dialog-host')
        const dialogRoot = dialogHost.attachShadow({ mode: 'open' })
        dialogRoot.innerHTML = '<input id="sd-file" type="file" style="display:none"><button type="button">Shadow dialog select</button><button type="button">Shadow sibling Publish</button><button type="button">Shadow sibling Delete</button><slot></slot>'
        dialogRoot.getElementById('sd-file').onchange = (e) => {
          document.getElementById('status').textContent = 'shadow-dialog:' + Array.from(e.target.files).map(f => f.name).join(',')
        }
        dialogRoot.querySelector('button').addEventListener('click', () => {
          const i = dialogRoot.getElementById('sd-file')
          i.value = ''
          i.click()
        })

        const slottedPayHost = document.getElementById('slotted-pay-host')
        const slottedPayRoot = slottedPayHost.attachShadow({ mode: 'open' })
        slottedPayRoot.innerHTML = '<button type="button" aria-label="Pay now"><slot></slot></button>'
        slottedPayRoot.querySelector('button').addEventListener('click', () => fetch('/hit/pay'))

        const slottedNavHost = document.getElementById('slotted-nav-host')
        const slottedNavRoot = slottedNavHost.attachShadow({ mode: 'open' })
        slottedNavRoot.innerHTML = '<a href="/hit/nav-link"><slot></slot></a>'

        const shadowInLabelHost = document.getElementById('shadow-in-label-host')
        const shadowInLabelRoot = shadowInLabelHost.attachShadow({ mode: 'open' })
        shadowInLabelRoot.innerHTML = '<button type="button">Shadow inside pay label</button>'

        const slBtnHost = document.getElementById('sl-button-host')
        const slBtnRoot = slBtnHost.attachShadow({ mode: 'open' })
        slBtnRoot.innerHTML = '<button type="button"><slot></slot></button>'
        slBtnRoot.querySelector('button').addEventListener('click', () => fetch('/hit/pay'))

        const shadowRoleBtn = document.getElementById('shadow-role-btn-host')
        const shadowRoleRoot = shadowRoleBtn.attachShadow({ mode: 'open' })
        shadowRoleRoot.innerHTML = '<span>Pay $10 shadow role</span>'

        document.getElementById('reset-guard-field').value = 'unsaved-draft'
      </script>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()

  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  let session
  try {
    session = await openBotBrowser({
      botId: 'upload-fc',
      profileRoot,
      headless: true,
      actionTimeout: 1_500,
      downloadGraceMs: 10,
      uploadRoots: async () => [profileRoot],
      ...browserOptions,
    })
  } catch (error) {
    if (!process.env.CI && !process.env.BROWSER_EXECUTABLE_PATH && error?.code === 'browser/unavailable') {
      t.skip('Chromium or Chrome is required for browser upload filechooser integration tests')
      return
    }
    throw error
  }
  t.after(() => session.close())

  const snap = await session.open(`http://127.0.0.1:${port}/`)

  // 1. Direct <input type="file"> uses setInputFiles directly without clicking the input.
  const directResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Direct file input'), [fileA]))
  assert.match(directResult, /direct:clip-a\.mp4/)
  assert.equal(hits.directClick, 0)

  // 2. Authorization runs BEFORE clicking button-triggered upload; denial prevents click and upload.
  const deniedActions = []
  await assert.rejects(
    gateScope.run(action => {
      deniedActions.push(action)
      throw new Error('upload denied')
    }, () => session.upload(refOf(snap, 'Select from computer'), [fileA])),
    /upload denied/,
  )
  assert.equal(deniedActions.length, 1)
  assert.equal(deniedActions[0].kind, 'upload')
  assert.equal(hits.modalButtonClick, 0)

  // 3. Instagram-style hidden <input type="file"> triggered by <button> succeeds after approval.
  const singleResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Select from computer'), [fileA]))
  assert.match(singleResult, /single:clip-a\.mp4/)
  assert.equal(hits.modalButtonClick, 1)

  // 4. Multiple files on single hidden input via filechooser fails cleanly, locks top-level origin,
  //    and unlocks after browser_snapshot.
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Select from computer'), [fileA, fileB])),
    error => {
      assert.match(error.message, /only accepts a single file/i)
      assert.match(error.message, /browser_snapshot/i)
      return true
    },
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Select multiple files'), [fileA, fileB])),
    /unknown result|browser_snapshot/i,
  )
  await session.snapshotText()

  // 5. Multiple files via button triggering hidden <input type="file" multiple>.
  const multiResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Select multiple files'), [fileA, fileB]))
  assert.match(multiResult, /multi:clip-a\.mp4,clip-b\.mp4/)

  // 6. Dynamically created <input type="file"> in button click handler.
  const dynamicResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Dynamic picker'), [fileB]))
  assert.match(dynamicResult, /dynamic:clip-b\.mp4/)

  // 7. Async delayed filechooser trigger (setTimeout).
  const asyncResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Async picker'), [fileA]))
  assert.match(asyncResult, /single:clip-a\.mp4/)

  // 8. <input type="button"> triggering hidden <input type="file"> succeeds promptly (no 5s setInputFiles timeout).
  const inputBtnResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Input button picker'), [fileB]))
  assert.match(inputBtnResult, /single:clip-b\.mp4/)

  // 9. Native <label for="hidden-file"> uses direct setInputFiles without clicking,
  //    while <label role="button" for="hidden-file"> uses filechooser click.
  const nativeLabelRefMatch = /\[ref=((?:f\d+)?e\d+)\]: Native label picker/.exec(snap)
  assert.ok(nativeLabelRefMatch, `missing ref for Native label picker in:\n${snap}`)
  const nativeLabelResult = await gateScope.run(() => {}, () => session.upload(nativeLabelRefMatch[1], [fileB]))
  assert.match(nativeLabelResult, /native-label:clip-b\.mp4/)
  assert.equal(hits.nativeLabelClick, 0)

  const roleLabelResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Role button label'), [fileA]))
  assert.match(roleLabelResult, /label:clip-a\.mp4/)

  // 10. Same-origin and cross-origin iframe buttons trigger page filechooser and upload cleanly.
  const sameFrameResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Same-origin frame upload'), [fileA]))
  assert.match(sameFrameResult, /frame:clip-a\.mp4/)
  const crossFrameResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Cross-origin frame upload'), [fileB]))
  assert.match(crossFrameResult, /frame:clip-b\.mp4/)

  // 11. Clicking a button that never opens a file chooser (or starts a download instead) fails
  //     cleanly, locks top-level origin until browser_snapshot, cancels unexpected downloads
  //     without invoking download authorization, and leaks no local paths.
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'No picker button'), [fileA])),
    error => {
      assert.match(error.message, /did not open a file chooser/i)
      assert.match(error.message, /browser_snapshot/i)
      assert.ok(!error.message.includes(profileRoot))
      return true
    },
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Select from computer'), [fileA])),
    /unknown result|browser_snapshot/i,
  )
  await session.snapshotText()

  const downloadGateKinds = []
  await assert.rejects(
    gateScope.run(action => {
      downloadGateKinds.push(action.kind)
    }, () => session.upload(refOf(snap, 'Download instead button'), [fileA])),
    error => {
      assert.match(error.message, /did not open a file chooser/i)
      assert.match(error.message, /canceled/i)
      return true
    },
  )
  assert.deepEqual(downloadGateKinds, ['upload'])
  await session.snapshotText()

  // 12. Disabled button fails cleanly via click error with zero unhandled rejections.
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Disabled picker'), [fileA])),
    /not enabled|Timeout/i,
  )

  // 13. Payment (including masked/blank aria-label, img[alt], nested [role="button"], ShadowRoot
  //     aria-labelledby & host aria-label), delete, publish, label-for-pay, wrapped-label-pay,
  //     label-for-linked-button, cross-shadow outer link, a[href], empty href="", cursor-pointer
  //     div, and GET-form submitter triggers are all refused before clicking.
  const payRefs = [...snap.matchAll(/- button "Pay now" [^\n]*\[ref=((?:f\d+)?e\d+)\]/g)].map(match => match[1])
  assert.ok(payRefs.length >= 2, `expected both text and img[alt] Pay now buttons in:\n${snap}`)
  for (const payRef of payRefs) {
    await assert.rejects(
      gateScope.run(() => {}, () => session.upload(payRef, [fileA])),
      /looks like a payment/i,
    )
  }
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Upload photo masked'), [fileA])),
    /looks like a payment/i,
  )
  const blankAriaMatch = /- button [^\n]*\[ref=((?:f\d+)?e\d+)\][^\n]*:\s*(?:\n\s+- img "icon"\n\s+- text: Pay now blank aria|.*Pay now blank aria)/.exec(snap)
  const blankAriaRef = blankAriaMatch?.[1] ?? (/button " "[^\n]*\[ref=((?:f\d+)?e\d+)\]/.exec(snap)?.[1])
  assert.ok(blankAriaRef, `missing ref for blank aria Pay now button in:\n${snap}`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(blankAriaRef, [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Nested pay upload'), [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Pay now shadow'), [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Shadow host upload'), [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Shadow linked upload'), [fileA])),
    /navigation link/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Empty href upload'), [fileA])),
    /navigation link/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Slotted pay upload'), [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Slotted nav upload'), [fileA])),
    /navigation link/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Shadow inside pay label'), [fileA])),
    /looks like a payment/i,
  )
  const imgPayRef = /- button(?: "Pay now")? [^\n]*\[ref=((?:f\d+)?e\d+)\][^\n]*:\n\s+- img "Pay now"/.exec(snap)?.[1]
  assert.ok(imgPayRef, `missing ref for img[alt="Pay now"] button in:\n${snap}`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(imgPayRef, [fileA])),
    /looks like a payment/i,
  )
  const slButtonRef = /- button(?: "Pay \$100")? [^\n]*\[ref=((?:f\d+)?e\d+)\][^\n]*:\n\s+- img "Pay \$100"/.exec(snap)?.[1]
  assert.ok(slButtonRef, `missing ref for slotted img[alt="Pay $100"] button in:\n${snap}`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(slButtonRef, [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Pay $10 shadow role'), [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Submit'), [fileA])),
    /looks like a post action/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Continue'), [fileA])),
    /looks like a post action/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Upload submit input'), [fileA])),
    /looks like a post action/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Upload image input'), [fileA])),
    /looks like a post action/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Upload submit button'), [fileA])),
    /looks like a post action/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Pay $10'), [fileA])),
    /looks like a payment/i,
  )
  // Unsupported non-upload form controls (checkbox, reset button, switch, contenteditable, role=link)
  // are rejected pre-click without mutating form or ARIA state.
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Agree checkbox'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Reset form button'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Toggle switch'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Auto-renew'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Accept checkbox button'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Input switch'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Upload terms'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Editable box'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Role link item'), [fileA])),
    /not a file input or upload trigger button/i,
  )
  const postRejectSnap = await session.snapshotText()
  assert.doesNotMatch(postRejectSnap, /checkbox "Agree checkbox" \[checked\]/)
  assert.doesNotMatch(postRejectSnap, /checkbox "Terms checkbox" \[checked\]/)
  assert.doesNotMatch(postRejectSnap, /switch "Toggle switch" \[checked\]/)
  assert.doesNotMatch(postRejectSnap, /switch "Auto-renew" \[checked\]/)
  assert.doesNotMatch(postRejectSnap, /checkbox "Accept checkbox button" \[checked\]/)
  assert.doesNotMatch(postRejectSnap, /switch "Input switch" \[checked\]/)
  assert.match(postRejectSnap, /unsaved-draft/)
  const linkedLabelRef = /\[ref=((?:f\d+)?e\d+)\]: Select via linked control/.exec(snap)
  assert.ok(linkedLabelRef, `missing ref for Select via linked control in:\n${snap}`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(linkedLabelRef[1], [fileA])),
    /navigation link/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Delete item'), [fileA])),
    /looks like a delete action/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Publish post'), [fileA])),
    /looks like a post action/i,
  )
  const payLabelRef = /\[ref=((?:f\d+)?e\d+)\]: Select file via pay label/.exec(snap)
  assert.ok(payLabelRef, `missing ref for Select file via pay label in:\n${snap}`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(payLabelRef[1], [fileA])),
    /looks like a payment/i,
  )
  const wrappedLabelRef = /\[ref=((?:f\d+)?e\d+)\]: Select file in wrapped label/.exec(snap)
  assert.ok(wrappedLabelRef, `missing ref for Select file in wrapped label in:\n${snap}`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(wrappedLabelRef[1], [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Pay now link'), [fileA])),
    /looks like a payment/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Plain upload link'), [fileA])),
    /navigation link/i,
  )
  const delDivRef = /\[ref=((?:f\d+)?e\d+)\]: Delete item div/.exec(snap)
  assert.ok(delDivRef, `missing ref for Delete item div in:\n${snap}`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(delDivRef[1], [fileA])),
    /looks like a delete action/i,
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(snap, 'Delete item GET'), [fileA])),
    /looks like a delete action/i,
  )
  assert.equal(hits.pay, 0)
  assert.equal(hits.del, 0)
  assert.equal(hits.pub, 0)
  assert.equal(hits.payLink, 0)
  assert.equal(hits.navLink, 0)

  // 14. Nested <span> inside <button>, non-navigating <a href="#">, <button type="button">
  //     inside a <form>, and shadow dialog upload (even with sibling Publish/Delete buttons &
  //     light-DOM "Delete" text) succeed cleanly.
  const nestedSpanResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Nested span upload'), [fileA]))
  assert.match(nestedSpanResult, /single:clip-a\.mp4/)
  const hashLinkResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Hash link picker'), [fileB]))
  assert.match(hashLinkResult, /single:clip-b\.mp4/)
  const formSafeBtnResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Form safe button upload'), [fileA]))
  assert.match(formSafeBtnResult, /single:clip-a\.mp4/)
  const shadowDialogResult = await gateScope.run(() => {}, () => session.upload(refOf(snap, 'Shadow dialog select'), [fileA]))
  assert.match(shadowDialogResult, /shadow-dialog:clip-a\.mp4/)

  // 15. TOCTOU: button mutating into "Pay now" while approval is pending is refused before click.
  const btnDone = signalPromise('btn')
  const armedSnap = await session.click(refOf(snap, 'Arm mutation'))
  await assert.rejects(
    gateScope.run(async () => {
      assert.ok(releases.get('btn'), 'button mutation trigger should be armed')
      releases.get('btn')()
      await btnDone
    }, () => session.upload(refOf(armedSnap, 'Mutating picker'), [fileA])),
    /looks like a payment/i,
  )
  assert.equal(hits.toctouClick, 0)

  // 16. TOCTOU: initially direct `<label for="file">` mutating `label.htmlFor = 'pay-btn'` during approval is refused before click.
  const labelDone = signalPromise('label')
  const armedLabelSnap = await session.click(refOf(armedSnap, 'Arm label mutation'))
  const labelToctouRef = /\[ref=((?:f\d+)?e\d+)\][^\n]*:\s*Label TOCTOU picker/.exec(armedLabelSnap)
  assert.ok(labelToctouRef, `missing ref for Label TOCTOU picker in:\n${armedLabelSnap}`)
  await assert.rejects(
    gateScope.run(async () => {
      assert.ok(releases.get('label'), 'label mutation trigger should be armed')
      releases.get('label')()
      await labelDone
    }, () => session.upload(labelToctouRef[1], [fileA])),
    /looks like a payment/i,
  )
  assert.equal(hits.pay, 0)

  // 17. browser_exec (runScript) upload() works on button-triggered hidden file input.
  const scriptResult = await gateScope.run(() => {}, () => session.runScript(`
    const ref = await findRef("Select from computer", "button")
    return await upload(ref, [${JSON.stringify(fileB)}])
  `))
  assert.match(scriptResult, /single:clip-b\.mp4/)

  // 18. Cross-origin navigation during approval wait throws action changed without clicking.
  const navDone = signalPromise('cross-origin')
  const armedNavSnap = await session.click(refOf(armedLabelSnap, 'Arm cross-origin nav'))
  const clicksBeforeNav = hits.modalButtonClick
  await assert.rejects(
    gateScope.run(async () => {
      assert.ok(releases.get('nav'), 'cross-origin nav trigger should be armed')
      releases.get('nav')()
      await navDone
      const deadline = Date.now() + 3_000
      while (!session.url().startsWith(`http://localhost:${port}/`) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      assert.ok(session.url().startsWith(`http://localhost:${port}/`), `expected cross-origin navigation, got ${session.url()}`)
    }, () => session.upload(refOf(armedNavSnap, 'Select from computer'), [fileA])),
    /action changed while approval was pending/i,
  )
  assert.equal(hits.modalButtonClick, clicksBeforeNav)

  // 19. Clicking a button that triggers a slow navigation returns promptly from click (noWaitAfter: true),
  //     fails cleanly without opening a file chooser, and locks unknownByOrigin until browser_snapshot.
  const freshSnap = await session.open(`http://127.0.0.1:${port}/`)
  await assert.rejects(
    gateScope.run(() => {}, () => session.upload(refOf(freshSnap, 'Slow nav button'), [fileA])),
    error => {
      assert.match(error.message, /did not open a file chooser/i)
      assert.match(error.message, /browser_snapshot/i)
      return true
    },
  )
  await assert.rejects(
    gateScope.run(() => {}, () => session.click(refOf(freshSnap, 'Select from computer'))),
    /unknown result|browser_snapshot/i,
  )
  await session.snapshotText()

  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(unhandled, [])
})
