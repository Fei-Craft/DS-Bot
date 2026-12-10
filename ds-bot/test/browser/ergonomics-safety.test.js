import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gateScope } from '../../src/host/browser/gate.js'
import { openBotBrowser } from '../../src/host/browser/session.js'

test('type() fallback refuses write/payment buttons, wrapped/dynamic/iframe credit-card fields, and off-target focus redirects', { timeout: 25_000 }, async (t) => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-type-safety-'))
  t.after(() => rmSync(profileRoot, { recursive: true, force: true }))
  const clicks = { pay: 0, del: 0, pub: 0 }
  const server = createServer((req, res) => {
    if (req.url === '/hit/pay') { clicks.pay += 1; res.end('ok'); return }
    if (req.url === '/hit/del') { clicks.del += 1; res.end('ok'); return }
    if (req.url === '/hit/pub') { clicks.pub += 1; res.end('ok'); return }
    if (req.url === '/card-iframe') {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end('<!doctype html><html><body><input id="iframe-cc" autocomplete="cc-number" aria-label="Iframe card"></body></html>')
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body>
      <button id="pay" onclick="fetch('/hit/pay')">Pay now</button>
      <button id="del" onclick="fetch('/hit/del')">Delete item</button>
      <button id="pub" onclick="fetch('/hit/pub')">Publish post</button>
      <div role="textbox" aria-label="Payment wrapper" style="padding:8px" tabindex="0"><input id="cc" autocomplete="cc-number"></div>
      <div role="textbox" aria-label="Dynamic payment" style="padding:8px" tabindex="0" onclick="document.getElementById('hidden-cc').focus()">Click to enter</div>
      <input id="hidden-cc" autocomplete="cc-number" aria-label="Hidden card">
      <div role="textbox" aria-label="Iframe wrapper" style="padding:8px" tabindex="0"><iframe src="/card-iframe" width="120" height="30"></iframe></div>
      <div role="textbox" aria-label="Iframe redirect" style="padding:8px" tabindex="0" onclick="document.getElementById('card-frame').contentWindow.document.getElementById('iframe-cc').focus()">Click iframe</div>
      <iframe id="card-frame" src="/card-iframe" width="120" height="30"></iframe>
      <div role="textbox" aria-label="Outside redirect" style="padding:8px" tabindex="0" onclick="document.getElementById('other-input').focus()">Click outside</div>
      <input id="other-input" aria-label="Other field">
      <div role="textbox" aria-label="Wrapped note" style="padding:8px" tabindex="0">Note box <input id="inner-note" aria-label="Inner note"></div>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()
  const session = await openBotBrowser({ botId: 'b1', profileRoot, headless: true, downloadGraceMs: 10 })
  t.after(() => session.close())

  const snap = await session.open(`http://127.0.0.1:${port}/`)
  const refOf = label => {
    const match = new RegExp(`"${label}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(snap)
    assert.ok(match, `missing ref for ${label} in:\n${snap}`)
    return match[1]
  }
  await assert.rejects(session.type(refOf('Pay now'), 'x'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Delete item'), 'x'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Publish post'), 'x'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Payment wrapper'), '4111111111111111'), /Payment details/)
  await assert.rejects(session.type(refOf('Dynamic payment'), '4111111111111111'), /custom text widget/)
  await assert.rejects(session.type(refOf('Iframe wrapper'), '4111111111111111'), /not an <input>/i)
  await assert.rejects(session.type(refOf('Iframe redirect'), '4111111111111111'), /custom text widget/)
  await assert.rejects(session.type(refOf('Outside redirect'), 'hijacked'), /custom text widget/)
  assert.deepEqual(clicks, { pay: 0, del: 0, pub: 0 })

  const typed = await session.type(refOf('Wrapped note'), 'safe text')
  assert.match(typed, /safe text/)
  assert.doesNotMatch(typed, /4111111111111111/)
  assert.doesNotMatch(typed, /hijacked/)
})

test('runScript no-done fallback and items/findRef preserve unobserved unknown-write lock', { timeout: 25_000 }, async (t) => {
  const profileRoot = mkdtempSync(join(tmpdir(), 'ds-bot-script-unknown-'))
  t.after(() => rmSync(profileRoot, { recursive: true, force: true }))
  const pendingResponses = []
  let posts = 0
  const server = createServer((req, res) => {
    if (req.url === '/hang' && req.method === 'POST') {
      posts += 1
      pendingResponses.push(res)
      return
    }
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><html><body>
      <button type="button" onclick="fetch('/hang', { method: 'POST' })">Publish report</button>
    </body></html>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    for (const res of pendingResponses) res.destroy()
    server.close()
  })
  const { port } = server.address()
  const session = await openBotBrowser({ botId: 'b1', profileRoot, headless: true, actionTimeout: 600, downloadGraceMs: 10 })
  t.after(() => session.close())

  const url = `http://127.0.0.1:${port}/`
  const fallback = await gateScope.run(async () => {}, () => session.runScript(`
    await goto(${JSON.stringify(url)})
    const ref = await findRef("Publish report", "button")
    await click(ref)
  `))
  assert.equal(posts, 1)
  assert.match(fallback, /unknown result/)

  // Neither findRef nor items nor no-done fallback may unlock the unobserved write.
  const ref = await session.runScript('await items(); return await findRef("Publish report", "button")')
  assert.ok(ref)
  await assert.rejects(
    gateScope.run(async () => {}, () => session.click(ref)),
    /unknown result/,
  )
  assert.equal(posts, 1)
})
