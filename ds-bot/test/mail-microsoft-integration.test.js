// End-to-end mail tools for an account signed in with Microsoft (Graph transport).
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')
const { mailSecretName } = await import('../src/host/connectors/mail/presets.js')

const ADDRESS = 'real@outlook.com'
const ACCOUNT = { id: 'm1', address: ADDRESS, provider: 'outlook', auth: 'microsoft' }
const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  connectors: { mail: { accounts: { m1: ACCOUNT } } },
}

const MICROSOFT_METADATA = {
  issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0',
  authorization_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
  token_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
  token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const notFound = () => new Response('', { status: 404 })

const ROW = {
  id: 'msg-1',
  internetMessageId: '<msg-1@outlook.com>',
  conversationId: 'conv-1',
  subject: 'Hello from Outlook',
  from: { emailAddress: { name: 'Sender', address: 'sender@example.test' } },
  toRecipients: [{ emailAddress: { name: '', address: ADDRESS } }],
  receivedDateTime: '2026-12-14T10:00:00Z',
  isRead: false,
  flag: { flagStatus: 'notFlagged' },
  hasAttachments: false,
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsb-ms-mail-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  return home
}

async function setup(t, makeFetch) {
  const oldId = process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID
  const oldSecret = process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET
  process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID = 'ms-client'
  process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET = 'ms-client-secret'
  t.after(() => {
    if (oldId === undefined) delete process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID
    else process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_ID = oldId
    if (oldSecret === undefined) delete process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET
    else process.env.DS_BOT_MICROSOFT_OAUTH_CLIENT_SECRET = oldSecret
  })
  const ctx = fakeContext()
  const home = makeHome()
  const calls = []
  const mailFetch = makeFetch(calls)
  const rt = createRuntime(ctx, { home, github: false, mail: { fetch: mailFetch } })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true })
  })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: mailSecretName(ADDRESS, 'TOKEN'), value: 'ms-access', label: 'test' })
  await rt.secretEndpoint('secret-set', { name: mailSecretName(ADDRESS, 'REFRESH'), value: 'ms-refresh', label: 'test' })
  return { rt, calls }
}

const tool = (rt, name) => {
  const found = rt.teamTools.find(d => d.name === name)
  assert.ok(found, `${name} tool must be registered`)
  return found
}
const exec = (id = 'call-1') => ({ agent: { id: 'm1' }, callId: id, concludeTurn: () => {} })

const graphFetch = (calls, overrides = {}) => async (url, init = {}) => {
  const href = String(url)
  const headers = new Headers(init.headers ?? {})
  calls.push({ url: href, method: init.method ?? 'GET', authorization: headers.get('authorization'), body: init.body })
  if (href.includes('.well-known')) return overrides.metadata === false ? notFound() : json(MICROSOFT_METADATA)
  if (href === MICROSOFT_METADATA.token_endpoint) {
    return json({ access_token: 'ms-access-new', refresh_token: 'ms-refresh-new', token_type: 'Bearer' })
  }
  if (href.startsWith('https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?')) {
    if (overrides.failGraph) return json({ error: { code: 'ErrorAccessDenied' } }, 403)
    return json({ value: [ROW] })
  }
  if (href.startsWith('https://graph.microsoft.com/v1.0/me/messages/msg-1?')) {
    return json({ ...ROW, body: { contentType: 'html', content: '<p>Hi <b>there</b></p>' }, internetMessageHeaders: [] })
  }
  if (href === 'https://graph.microsoft.com/v1.0/me/sendMail' && init.method === 'POST') {
    return overrides.failSend ? json({ error: { code: 'ErrorInternalServerError' } }, 500) : new Response(null, { status: 202 })
  }
  return notFound()
}

test('mail_search and mail_read work over Microsoft Graph with the stored token', async (t) => {
  const { rt, calls } = await setup(t, calls => graphFetch(calls))
  const listed = await tool(rt, 'mail_search').execute({ subject: 'Outlook' }, exec('s1'))
  assert.match(listed, /\[msg-1\] .*Sender <sender@example\.test> → real@outlook\.com — Hello from Outlook \(unread\)/)
  const read = await tool(rt, 'mail_read').execute({ uid: 'msg-1' }, exec('r1'))
  assert.match(read, /From: Sender <sender@example\.test>/)
  assert.match(read, /Subject: Hello from Outlook/)
  assert.match(read, /Hi there/)
  const searchCall = calls.find(c => c.url.startsWith('https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?'))
  assert.equal(searchCall.authorization, 'Bearer ms-access')
  assert.match(searchCall.url, /\$search=subject%3A%22Outlook%22|%24search=/)
  assert.equal(calls.some(c => c.url.includes('oauth2.googleapis.com')), false)
})

test('a Graph 401 refreshes the Microsoft token once and retries the call', async (t) => {
  let graphCalls = 0
  const { rt, calls } = await setup(t, calls => async (url, init = {}) => {
    const href = String(url)
    if (href.startsWith('https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?')) {
      graphCalls += 1
      const headers = new Headers(init.headers ?? {})
      calls.push({ url: href, authorization: headers.get('authorization') })
      if (graphCalls === 1) return json({ error: { code: 'InvalidAuthenticationToken' } }, 401)
      return json({ value: [ROW] })
    }
    calls.push({ url: href, body: init.body })
    return graphFetch([])(url, init)
  })
  const listed = await tool(rt, 'mail_search').execute({}, exec('s2'))
  assert.match(listed, /Hello from Outlook/)
  const graphAuth = calls.filter(c => c.url.startsWith('https://graph.microsoft.com')).map(c => c.authorization)
  assert.deepEqual(graphAuth, ['Bearer ms-access', 'Bearer ms-access-new'])
  const tokenCall = calls.find(c => c.url === MICROSOFT_METADATA.token_endpoint)
  assert.ok(tokenCall, 'token refresh must hit the Microsoft token endpoint')
  const tokenBody = String(tokenCall.body ?? '')
  assert.match(tokenBody, /client_id=ms-client/)
  assert.doesNotMatch(tokenBody, /client_secret/)
  assert.equal(rt.secretValue(mailSecretName(ADDRESS, 'TOKEN')), 'ms-access-new')
  assert.equal(rt.secretValue(mailSecretName(ADDRESS, 'REFRESH')), 'ms-refresh-new')
})

test('mail_send creates a confirmation card and sends through Graph /sendMail after Send', async (t) => {
  const { rt, calls } = await setup(t, calls => graphFetch(calls))
  await tool(rt, 'mail_send').execute({ to: 'alice@example.test', subject: 'Hello', body: 'Body text' }, exec('s3'))
  const request = rt.state.mailRequests.m1.at(-1)
  assert.equal(request.status, 'pending')
  assert.equal(calls.some(c => c.url === 'https://graph.microsoft.com/v1.0/me/sendMail'), false, 'nothing goes out before Send')
  await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  assert.equal(request.status, 'sent')
  const sent = calls.find(c => c.url === 'https://graph.microsoft.com/v1.0/me/sendMail')
  assert.ok(sent, 'Graph sendMail must be called')
  assert.equal(sent.authorization, 'Bearer ms-access')
  const mime = Buffer.from(String(sent.body), 'base64').toString('utf8')
  assert.match(mime, /To: alice@example\.test/)
  assert.match(mime, /Subject: Hello/)
  assert.match(mime, /Body text/)
})

test('a Graph error surfaces as a failed mail_send', async (t) => {
  const { rt } = await setup(t, calls => graphFetch(calls, { failSend: true }))
  await tool(rt, 'mail_send').execute({ to: 'alice@example.test', subject: 'Hello', body: 'Body text' }, exec('s4'))
  const request = rt.state.mailRequests.m1.at(-1)
  await rt.connectorEndpoint('mail-send-answer', { requestId: request.id, choice: 'send' })
  assert.equal(request.status, 'failed')
  assert.ok(request.error, 'the failure reason is recorded on the card')
})
