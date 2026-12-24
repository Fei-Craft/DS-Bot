import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { connectMicrosoft, MAX_MIME_BYTES } from '../src/host/connectors/mail/microsoft.js'
import { buildMailMime } from '../src/host/connectors/mail/transport.js'

const account = { address: 'owner@outlook.test' }
const GRAPH = 'https://graph.microsoft.com/v1.0/me'

const graphMessage = (overrides = {}) => ({
  id: 'AAMkAGI2',
  internetMessageId: '<m1@outlook.test>',
  conversationId: 'conv-1',
  subject: 'Cita médica',
  from: { emailAddress: { name: 'Ana', address: 'ana@example.com' } },
  toRecipients: [{ emailAddress: { name: 'Owner', address: 'owner@outlook.test' } }],
  ccRecipients: [],
  receivedDateTime: '2026-01-15T10:00:00Z',
  isRead: false,
  flag: { flagStatus: 'flagged' },
  hasAttachments: false,
  body: { contentType: 'text', content: 'resultado de laboratorio' },
  internetMessageHeaders: [],
  ...overrides,
})

const fakeGraph = (handler) => {
  const calls = []
  const fetch = async (url, init = {}) => {
    const entry = { url: String(url), method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body, signal: init.signal }
    calls.push(entry)
    return handler(entry, calls)
  }
  return { fetch, calls }
}

const sessionOf = (handler, extra = {}) => {
  const graph = fakeGraph(handler)
  let token = 'access-1'
  const session = connectMicrosoft(account, {
    token: () => token,
    refresh: async () => { token = 'access-2'; return true },
    fetch: graph.fetch,
    ...extra,
  })
  return { session, calls: graph.calls, getToken: () => token }
}

test('search builds KQL search and OData filter and maps rows', async () => {
  const { session, calls } = sessionOf(() => Response.json({ value: [graphMessage()] }))
  const rows = await session.search({
    from: 'ana@example.com', subject: 'Cita médica', text: 'resultado',
    unread: true, since: '2026-01-01', before: '2026-02-01', limit: 10,
  })
  assert.equal(calls.length, 1)
  const url = new URL(calls[0].url)
  assert.equal(url.origin + url.pathname, `${GRAPH}/mailFolders/inbox/messages`)
  assert.equal(url.searchParams.get('$top'), '50')
  const search = url.searchParams.get('$search')
  assert.equal(search, String.raw`"from:\"ana@example.com\" subject:\"Cita médica\" \"resultado\" isread:false received>=2025-12-31 received<=2026-02-03"`)
  assert.equal(url.searchParams.get('$filter'), null)
  assert.deepEqual(rows, [{
    uid: 'AAMkAGI2', folder: 'microsoft', from: 'Ana <ana@example.com>',
    to: 'Owner <owner@outlook.test>', subject: 'Cita médica',
    date: '2026-01-15T10:00:00Z', seen: false, flagged: true,
  }])
})

test('search without a query filters with OData and targets the inbox folder', async () => {
  const { session, calls } = sessionOf(() => Response.json({ value: [graphMessage()] }))
  await session.search({ unread: true, since: '2026-01-01', before: '2026-02-01', limit: 10 })
  const url = new URL(calls[0].url)
  assert.equal(url.origin + url.pathname, `${GRAPH}/mailFolders/inbox/messages`)
  assert.equal(url.searchParams.get('$search'), null)
  assert.equal(url.searchParams.get('$filter'), 'isRead eq false and receivedDateTime ge 2026-01-01T00:00:00.000Z and receivedDateTime le 2026-02-01T00:00:00.000Z')
})

test('search filters server-chosen rows precisely and pages through nextLink', async () => {
  const next = `${GRAPH}/mailFolders/inbox/messages?$skiptoken=next`
  const { session, calls } = sessionOf((entry) => {
    if (entry.url.includes('skiptoken=next')) {
      return Response.json({ value: [graphMessage({ id: 'm-ok-2', receivedDateTime: '2026-01-20T09:00:00Z', isRead: false })] })
    }
    return Response.json({
      value: [
        graphMessage({ id: 'm-read', isRead: true }),
        graphMessage({ id: 'm-old', receivedDateTime: '2025-12-31T23:59:59Z' }),
        graphMessage({ id: 'm-future', receivedDateTime: '2026-02-02T00:00:00Z' }),
        graphMessage({ id: 'm-ok-1', receivedDateTime: '2026-01-10T09:00:00Z' }),
      ],
      '@odata.nextLink': next,
    })
  })
  const rows = await session.search({ subject: 'Cita', unread: true, since: '2026-01-01T00:00:00.000Z', before: '2026-02-01T00:00:00.000Z', limit: 2 })
  assert.deepEqual(rows.map(r => r.uid), ['m-ok-1', 'm-ok-2'])
  assert.equal(calls.length, 2)
  assert.equal(new URL(calls[0].url).searchParams.get('$filter'), null)
  assert.ok(calls[0].url.includes('mailFolders/inbox/messages'))
})

test('search rejects invalid since and before dates before calling Graph', async () => {
  const { session, calls } = sessionOf(() => { throw new Error('fetch must not be called') })
  await assert.rejects(session.search({ subject: 'Cita', since: 'not-a-date' }), /Invalid mail search date: not-a-date/)
  await assert.rejects(session.search({ subject: 'Cita', before: '2026-13-45' }), /Invalid mail search date: 2026-13-45/)
  await assert.rejects(session.search({ since: 'nope' }), /Invalid mail search date: nope/)
  assert.equal(calls.length, 0)
})

test('search escapes quotes and backslashes in KQL values', async () => {
  const { session, calls } = sessionOf(() => Response.json({ value: [] }))
  await session.search({ subject: 'say "hi" \\ there', text: '' })
  const search = new URL(calls[0].url).searchParams.get('$search')
  assert.equal(search, String.raw`"subject:\"say \\\"hi\\\" \\\\ there\""`)
})

test('search normalizes folder names and rejects unknown folders', async () => {
  const { session, calls } = sessionOf(() => Response.json({ value: [] }))
  await session.search({ folder: 'Sent Items', subject: 'Hola' })
  assert.equal(new URL(calls[0].url).pathname, '/v1.0/me/mailFolders/sentitems/messages')
  await session.search({ folder: 'Junk Email' })
  assert.equal(new URL(calls[1].url).pathname, '/v1.0/me/mailFolders/junkemail/messages')
  await session.search({ folder: 'INBOX' })
  assert.equal(new URL(calls[2].url).pathname, '/v1.0/me/mailFolders/inbox/messages')
  await assert.rejects(session.search({ folder: 'Archivo viejo' }), /Unknown mail folder: Archivo viejo/)
  assert.equal(calls.length, 3)
})

test('read returns the normal message fields and converts HTML to text', async () => {
  const html = '<p>Hola &amp; <b>adiós</b></p><p>Segunda línea</p>'
  const { session, calls } = sessionOf((entry) => {
    if (entry.url.includes('/attachments')) {
      return Response.json({ value: [{ id: 'att-1', name: 'informe.pdf', size: 3, contentType: 'application/pdf' }] })
    }
    return Response.json(graphMessage({
      hasAttachments: true,
      body: { contentType: 'html', content: html },
      internetMessageHeaders: [
        { name: 'References', value: '<root@outlook.test> <parent@outlook.test>' },
        { name: 'In-Reply-To', value: '<parent@outlook.test>' },
      ],
    }))
  })
  const { messages } = await session.read({ uid: 'AAMkAGI2' })
  assert.equal(messages.length, 1)
  const [message] = messages
  assert.equal(message.uid, 'AAMkAGI2')
  assert.equal(message.folder, 'microsoft')
  assert.equal(message.messageId, '<m1@outlook.test>')
  assert.equal(message.subject, 'Cita médica')
  assert.equal(message.from, 'Ana <ana@example.com>')
  assert.equal(message.to, 'Owner <owner@outlook.test>')
  assert.equal(message.cc, '')
  assert.equal(message.date, '2026-01-15T10:00:00Z')
  assert.equal(message.seen, false)
  assert.equal(message.flagged, true)
  assert.equal(message.text, 'Hola & adiós\nSegunda línea')
  assert.equal(message.html, html)
  assert.deepEqual(message.references, ['<root@outlook.test>', '<parent@outlook.test>'])
  assert.deepEqual(message.attachments, [{ filename: 'informe.pdf', size: 3, attachmentId: 'att-1' }])
  assert.match(calls[0].url, /internetMessageHeaders/)
  assert.ok(calls.some(call => call.url.includes('/messages/AAMkAGI2/attachments?$select=id,name,size,contentType')))
})

test('read without headers returns empty references', async () => {
  const { session } = sessionOf(() => Response.json(graphMessage()))
  const { messages } = await session.read({ uid: 'AAMkAGI2' })
  assert.deepEqual(messages[0].references, [])
})

test('read with thread lists conversation messages oldest first without duplicates', async () => {
  const main = graphMessage({ id: 'm2', receivedDateTime: '2026-01-15T10:00:00Z' })
  const earlier = graphMessage({ id: 'm1', receivedDateTime: '2026-01-14T09:00:00Z', subject: 'Re: Cita médica' })
  const later = graphMessage({ id: 'm3', receivedDateTime: '2026-01-16T08:00:00Z', subject: 'Re: Cita médica' })
  const order = [main, later, earlier]
  const { session, calls } = sessionOf((entry) => {
    if (entry.url.includes('/messages?')) return Response.json({ value: order })
    const id = entry.url.match(/\/messages\/([^?]+)/)?.[1]
    return Response.json([main, earlier, later].find(m => m.id === id))
  })
  const { messages } = await session.read({ uid: 'm2', thread: true })
  assert.deepEqual(messages.map(m => m.uid), ['m1', 'm2', 'm3'])
  assert.ok(calls.some(call => call.url.includes('/messages?')))
  const threadCall = calls.find(call => call.url.includes('/messages?'))
  const threadUrl = new URL(threadCall.url)
  assert.equal(
    threadUrl.searchParams.get('$filter'),
    "receivedDateTime ge 1970-01-01T00:00:00Z and conversationId eq 'conv-1'",
  )
  assert.equal(threadUrl.searchParams.get('$orderby'), 'receivedDateTime asc')
  assert.equal(messages.filter(m => m.uid === 'm2').length, 1)
})

test('read with thread keeps the requested message in a conversation longer than 50 messages', async () => {
  const all = Array.from({ length: 60 }, (_, index) => graphMessage({
    id: `m${index}`,
    receivedDateTime: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  }))
  const main = all[59]
  const firstPage = all.slice(0, 50)
  const { session } = sessionOf((entry) => {
    if (entry.url.includes('/messages?')) return Response.json({ value: firstPage })
    const id = entry.url.match(/\/messages\/([^?]+)/)?.[1]
    return Response.json(all.find(m => m.id === id))
  })
  const { messages } = await session.read({ uid: main.id, thread: true })
  assert.equal(messages.length, 50)
  assert.ok(messages.some(m => m.uid === main.id), 'the requested message is included')
  assert.equal(messages.at(-1).uid, main.id, 'messages stay ordered oldest first')
})

test('saveAttachment writes the raw bytes of the chosen attachment', async () => {
  const bytes = Buffer.from([0, 255, 65])
  const { session, calls } = sessionOf((entry) => {
    if (entry.url.includes('/$value')) return new Response(bytes)
    return Response.json({
      value: [
        { id: 'att-0', name: 'other.bin', size: 1 },
        { id: 'att-1', name: 'photo.bin', size: bytes.length },
      ],
    })
  })
  const dir = await mkdtemp(join(tmpdir(), 'ms-mail-'))
  const target = join(dir, 'photo.bin')
  const saved = await session.saveAttachment({ uid: 'AAMkAGI2', filename: 'photo.bin', to: target })
  assert.equal(saved.path, target)
  assert.equal(saved.filename, 'photo.bin')
  assert.equal(saved.bytes, 3)
  assert.deepEqual(await readFile(target), bytes)
  assert.ok(calls.some(call => call.url === `${GRAPH}/messages/AAMkAGI2/attachments/att-1/$value`))
})

test('saveAttachment fails on a missing or wrong filename and writes nothing', async () => {
  const { session } = sessionOf((entry) => {
    if (entry.url.includes('/$value')) return new Response(Buffer.from('unexpected'))
    return Response.json({ value: [{ id: 'att-1', name: 'photo.bin', size: 3 }] })
  })
  const dir = await mkdtemp(join(tmpdir(), 'ms-mail-'))
  await assert.rejects(session.saveAttachment({ uid: 'AAMkAGI2', filename: 'other.bin', to: join(dir, 'x') }), /No such attachment/)
  assert.deepEqual(await readdir(dir), [])
})

test('a 401 refreshes once and retries with the new token', async () => {
  let first = true
  const { session, calls } = sessionOf(() => {
    if (first) { first = false; return new Response(null, { status: 401 }) }
    return Response.json({ value: [graphMessage()] })
  })
  const rows = await session.search({ subject: 'Hola' })
  assert.equal(rows.length, 1)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].headers.Authorization, 'Bearer access-1')
  assert.equal(calls[1].headers.Authorization, 'Bearer access-2')
})

test('a second 401 fails with the Graph status and does not loop', async () => {
  const { session, calls } = sessionOf(() => new Response(null, { status: 401 }))
  await assert.rejects(session.search({ subject: 'Hola' }), /Microsoft Graph answered 401/)
  assert.equal(calls.length, 2)
})

test('a failed refresh does not loop and surfaces the Graph status', async () => {
  let refreshCalls = 0
  const { session, calls } = sessionOf(() => new Response(null, { status: 401 }), {
    refresh: async () => { refreshCalls += 1; return false },
  })
  await assert.rejects(session.search({ subject: 'Hola' }), /Microsoft Graph answered 401/)
  assert.equal(refreshCalls, 1)
  assert.equal(calls.length, 1)
})

test('a GET 429 waits for Retry-After and retries, bounded', async () => {
  let first = true
  const { session, calls } = sessionOf(() => {
    if (first) {
      first = false
      return new Response(null, { status: 429, headers: { 'retry-after': '0' } })
    }
    return Response.json({ value: [graphMessage()] })
  })
  const rows = await session.search({ subject: 'Hola' })
  assert.equal(rows.length, 1)
  assert.equal(calls.length, 2)

  const always = sessionOf(() => new Response(null, { status: 429, headers: { 'retry-after': '0' } }))
  await assert.rejects(always.session.search({ subject: 'Hola' }), /Microsoft Graph answered 429/)
  assert.equal(always.calls.length, 4)
})

test('closing while a 429 response body is cancelling leaves no unhandled rejection', async () => {
  const releaseCancel = Promise.withResolvers()
  let cancelStarted
  const cancellation = new Promise(resolve => { cancelStarted = resolve })
  const session = connectMicrosoft(account, {
    token: () => 'access-1',
    fetch: async () => ({
      status: 429,
      ok: false,
      headers: new Headers({ 'retry-after': '0' }),
      body: { cancel: () => { cancelStarted(); return releaseCancel.promise } },
    }),
  })
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const pending = session.search({ subject: 'Hola' })
    await cancellation
    await session.close()
    releaseCancel.resolve()
    await assert.rejects(pending, error => error.code === 'bot/mail-closed')
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('a POST 429 is not retried', async () => {
  let first = true
  const { session, calls } = sessionOf(() => {
    if (first) {
      first = false
      return new Response(null, { status: 429, headers: { 'retry-after': '0' } })
    }
    return new Response(null, { status: 202 })
  })
  await assert.rejects(session.send({ to: 'dest@example.com', subject: 'x', text: 'y' }), /Microsoft Graph answered 429/)
  assert.equal(calls.length, 1)
})

test('close aborts an in-flight request and later calls fail as closed', async () => {
  const { session, calls } = sessionOf((entry) => new Promise((_, reject) => {
    entry.signal.addEventListener('abort', () => reject(entry.signal.reason ?? new Error('aborted')), { once: true })
  }))
  const pending = session.search({ subject: 'Hola' })
  await new Promise(resolve => setImmediate(resolve))
  await session.close()
  await assert.rejects(pending, error => error.code === 'bot/mail-closed')
  assert.equal(session.usable, false)
  await assert.rejects(session.search({ subject: 'Hola' }), error => error.code === 'bot/mail-closed')
  assert.equal(calls.length, 1)
})

test('buildMailMime returns standard-base64 MIME bytes with attachments', async () => {
  const raw = await buildMailMime(account.address, {
    to: 'dest@example.com', subject: 'Prueba', text: 'hola', attachments: [{ filename: 'a.txt', content: Buffer.from('hi') }],
  })
  assert.ok(Buffer.isBuffer(raw))
  const mime = raw.toString('utf8')
  assert.match(mime, /^From: owner@outlook\.test/m)
  assert.match(mime, /^To: dest@example\.com/m)
  assert.match(mime, /^Subject: Prueba/m)
  assert.match(mime, /filename=a\.txt/)
  assert.match(mime, /aGk=/)
  assert.equal(Buffer.from(raw.toString('base64'), 'base64').toString('utf8'), mime)
})

test('draft posts base64 MIME to /messages and returns the draft id', async () => {
  const { session, calls } = sessionOf(() => Response.json({ id: 'draft-1' }, { status: 201 }))
  const result = await session.draft({
    to: 'dest@example.com', cc: 'copy@example.com', bcc: 'hidden@example.com',
    subject: 'Borrador', text: 'contenido', attachments: [{ filename: 'a.txt', content: Buffer.from('hi') }],
  })
  assert.deepEqual(result, { folder: 'DRAFT', id: 'draft-1' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url, `${GRAPH}/messages`)
  assert.equal(calls[0].headers['Content-Type'], 'text/plain')
  const mime = Buffer.from(calls[0].body, 'base64').toString('utf8')
  assert.match(mime, /^To: dest@example\.com/m)
  assert.match(mime, /^Cc: copy@example\.com/m)
  assert.match(mime, /^Subject: Borrador/m)
  assert.match(mime, /contenido/)
  assert.match(mime, /filename=a\.txt/)
  assert.match(mime, /aGk=/)
})

test('send posts base64 MIME to /sendMail and accepts an empty 202', async () => {
  const { session, calls } = sessionOf(() => new Response(null, { status: 202 }))
  let guarded = 0
  const result = await session.send({ to: 'dest@example.com', subject: 'Enviar', text: 'cuerpo' }, {
    assertBeforeDispatch: () => { guarded += 1 },
  })
  assert.deepEqual(result, {})
  assert.equal(guarded, 2)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].url, `${GRAPH}/sendMail`)
  assert.equal(calls[0].headers['Content-Type'], 'text/plain')
  const mime = Buffer.from(calls[0].body, 'base64').toString('utf8')
  assert.match(mime, /^To: dest@example\.com/m)
  assert.match(mime, /^Subject: Enviar/m)
  assert.match(mime, /cuerpo/)
})

test('send does not dispatch when the guard throws or the message is too large', async () => {
  const blocked = sessionOf(() => { throw new Error('fetch must not be called') })
  await assert.rejects(blocked.session.send({ to: 'dest@example.com', subject: 'x', text: 'y' }, {
    assertBeforeDispatch: () => { throw new Error('not approved') },
  }), /not approved/)
  assert.equal(blocked.calls.length, 0)

  const oversized = sessionOf(() => { throw new Error('fetch must not be called') })
  const big = Buffer.alloc(MAX_MIME_BYTES, 65)
  await assert.rejects(oversized.session.send({
    to: 'dest@example.com', subject: 'x', text: 'y',
    attachments: [{ filename: 'big.bin', content: big }],
  }), /too large to send/)
  assert.equal(oversized.calls.length, 0)
  await assert.rejects(oversized.session.draft({
    to: 'dest@example.com', subject: 'x', text: 'y',
    attachments: [{ filename: 'big.bin', content: big }],
  }), /too large to send/)
  assert.equal(oversized.calls.length, 0)
})

test('a 401 during send refreshes once and retries; a failed refresh does not dispatch twice', async () => {
  let first = true
  const ok = sessionOf(() => {
    if (first) { first = false; return new Response(null, { status: 401 }) }
    return new Response(null, { status: 202 })
  })
  await ok.session.send({ to: 'dest@example.com', subject: 'x', text: 'y' })
  assert.equal(ok.calls.length, 2)
  assert.equal(ok.calls[1].headers.Authorization, 'Bearer access-2')
  assert.equal(ok.calls[1].body, ok.calls[0].body)

  let refreshCalls = 0
  const refused = sessionOf(() => new Response(null, { status: 401 }), {
    refresh: async () => { refreshCalls += 1; return false },
  })
  await assert.rejects(refused.session.send({ to: 'dest@example.com', subject: 'x', text: 'y' }), /Microsoft Graph answered 401/)
  assert.equal(refreshCalls, 1)
  assert.equal(refused.calls.length, 1)
})

test('update sends one PATCH for seen and flagged, and moves through /move', async () => {
  const { session, calls } = sessionOf(() => new Response(null, { status: 204 }))
  await session.update({ uid: 'AAMkAGI2', seen: true, flagged: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'PATCH')
  assert.equal(calls[0].url, `${GRAPH}/messages/AAMkAGI2`)
  assert.equal(calls[0].headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].body), { isRead: true, flag: { flagStatus: 'flagged' } })

  await session.update({ uid: 'AAMkAGI2', move: 'Archive' })
  assert.equal(calls[1].method, 'POST')
  assert.equal(calls[1].url, `${GRAPH}/messages/AAMkAGI2/move`)
  assert.deepEqual(JSON.parse(calls[1].body), { destinationId: 'archive' })

  await session.update({ uid: 'AAMkAGI2', move: 'trash' })
  assert.deepEqual(JSON.parse(calls[2].body), { destinationId: 'deleteditems' })

  await session.update({ uid: 'AAMkAGI2', seen: false, move: 'Junk Email' })
  assert.equal(calls.length, 5)
  assert.deepEqual(JSON.parse(calls[3].body), { isRead: false })
  assert.deepEqual(JSON.parse(calls[4].body), { destinationId: 'junkemail' })

  await assert.rejects(session.update({ uid: 'AAMkAGI2', move: 'Nowhere' }), /Unknown mail folder: Nowhere/)
  assert.equal(calls.length, 5)
})
