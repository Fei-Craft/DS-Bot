import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { normalizeView, VIEW_BYTE_LIMIT, viewBytes } from '../src/deep-view/core.js'
import { goalProvider, unpackedPath } from '../src/host/goal-skills.js'
import { replyText } from '../src/host/parts.js'
import { fakeContext } from './fake-ctx.js'

let rt

const TEAM = {
  version: 1,
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: 'Lead', sessionId: 'chief', createdAt: 1 },
    writer: {
      id: 'writer', name: 'Writer', role: 'Write', sessionId: 'writer-now', createdAt: 2,
      segments: [{ sessionId: 'writer-old', endedAt: 1 }],
    },
  },
  rooms: { r1: { id: 'r1', name: 'Ops', members: ['writer'], mode: 'admin', admin: 'writer', named: true, sessions: { writer: 'writer-group' } } },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
}

const CHOICES = { type: 'options', id: 'pick', options: [{ label: 'A' }, { label: 'B' }] }
const METER = { type: 'metric', label: '进度', value: '70%' }

async function start() {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const ctx = fakeContext()
  const sent = []
  const sessionMap = new Map()
  const sessionOf = (sessionId) => {
    if (!sessionMap.has(sessionId)) {
      const events = []
      sessionMap.set(sessionId, { id: sessionId, events, snapshotEvents() { return [...events] } })
    }
    return sessionMap.get(sessionId)
  }
  let flushError
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({
        agent: {
          session: sessionOf(sessionId),
          followup(message, options) {
            sent.push({ sessionId, message, options })
            sessionOf(sessionId).events.push({
              type: 'agent/inbox/spliced',
              data: {
                target: 'next-turn',
                start: 0,
                removedCount: 0,
                inserted: [{
                  id: options?.idempotencyKey ?? message.id,
                  content: message.content,
                  source: message.source ?? {},
                }],
              },
            })
          },
        },
      }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => { if (flushError !== undefined) throw flushError } },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  rt = createRuntime(ctx, { home })
  // show_view lives in the agent scope; a Bot agent appearing registers it.
  await ctx.emitAsync('agent/created', { agent: ctx.scopeAgent('writer-now') })
  let seq = 0
  const emit = (id, type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, { type, seq: ++seq, data })
    }
  }
  const show = async (sessionId, args, callId = 'call-1') => {
    let concluded = false
    const text = await rt.teamTools.find(d => d.name === 'show_view').execute(args, {
      agent: { id: sessionId }, callId, concludeTurn() { concluded = true },
    })
    return { text, concluded }
  }
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint, payload }),
  }))).json()
  const team = async () => (await call('state', {})).value
  return {
    home, ctx, emit, show, call, team, sent,
    failFlush(error) { flushError = error },
    stop: async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) },
  }
}

const text = value => [{ type: 'text', text: value }]

async function prepareIssue(args = {}) {
  const prepared = await rt.teamTools.find(tool => tool.name === 'prepare_ds_bot_issue').execute({
    title: 'Chat history disappears',
    what: 'Expected the conversation to stay open.',
    steps: '1. Open chat.\n2. Reload.',
    ...args,
  }, { agent: { id: 'writer-now' } })
  return JSON.parse(prepared.slice(prepared.indexOf('\n') + 1))
}

test('the bundled report skill can be invoked by the model and by the user with strict trigger boundaries', async () => {
  const provider = goalProvider()
  const item = (await provider.list()).find(skill => skill.name === 'report-ds-bot-issue')
  assert.deepEqual(item.invocation, { modelInvocable: true, userInvocable: true })
  assert.ok(item.description.length <= 500)
  assert.match(item.description, /Do not use for user code errors/i)
  assert.match(item.description, /Never open the approval card before the user agrees/i)
  const full = await provider.get(item)
  assert.match(full.content, /prepare_ds_bot_issue.*show_view/)
  assert.match(full.content, /Fei-Craft\/DS-Bot/)
  const suffix = join('node_modules', 'ds-bot', 'src', 'host', 'skills', 'report-ds-bot-issue')
  assert.equal(unpackedPath(join('opt', 'app.asar', suffix)), join('opt', 'app.asar.unpacked', suffix))
  assert.equal(unpackedPath(join('opt', suffix)), join('opt', suffix))
})

test('issue preparation keeps its original tool description and own-chat boundary', async (t) => {
  const { stop } = await start()
  t.after(stop)
  const tool = rt.teamTools.find(item => item.name === 'prepare_ds_bot_issue')
  const args = { title: 'Chat history disappears', what: 'Expected the conversation to stay open.', steps: 'Open chat and reload.' }
  assert.match(await tool.execute(args, { agent: { id: 'writer-group' } }), /in your own chat/)
  assert.equal(tool.description, 'Prepare a public DS Bot bug report after the user agrees to file one for a DS Bot defect. Read the report-ds-bot-issue skill first. This does not publish anything.')

  const { goalSkillPath } = await import('../src/host/goal-skills.js')
  const packed = join('opt', 'app.asar', 'node_modules', 'ds-bot', 'src', 'host', 'skills')
  const unpacked = join('opt', 'app.asar.unpacked', 'node_modules', 'ds-bot', 'src', 'host', 'skills')
  for (const name of ['goal-grill', 'report-ds-bot-issue']) {
    assert.equal(goalSkillPath(name, packed), join(unpacked, name, 'SKILL.md'))
  }
})

test('a JSON-encoded issue preview still requires the exact draft, chat and confirmation', async t => {
  const { call, show, team, stop } = await start()
  t.after(stop)
  let writes = 0
  rt.publishDsBotIssue = async () => { writes += 1 }
  const draft = await prepareIssue()
  const encoded = { ...draft, view: JSON.stringify(draft.view) }
  const wrapped = await show('writer-now', { view: JSON.stringify(draft) })
  assert.match(wrapped.text, /Pass the show_view arguments separately/)
  assert.equal(wrapped.concluded, false)
  const changed = structuredClone(draft.view)
  changed.children[1].text = 'Different report'
  assert.match((await show('writer-now', { ...draft, view: JSON.stringify(changed) })).text, /draft changed or expired/)
  assert.match((await show('chief', encoded)).text, /draft changed or expired/)
  const result = await show('writer-now', encoded)
  assert.equal(result.concluded, true, result.text)
  const pending = (await team()).views['writer-now']
  assert.deepEqual(pending.view, draft.view)
  assert.match((await show('writer-now', encoded)).text, /draft changed or expired/)
  assert.equal(writes, 0)
  const reply = { sessionId: 'writer-now', viewId: pending.id, action: draft.view.children.at(-1).id, values: { confirmed: true } }
  assert.equal((await call('view-reply', reply)).ok, true)
  assert.equal((await call('view-reply', reply)).ok, false)
  assert.equal(writes, 1)
})

test('only the matching affirmative view reply publishes the redacted issue shown to the user', async (t) => {
  const { call, show, team, sent, stop } = await start()
  t.after(stop)
  const writes = []
  const savedSecret = ['only', 'known', 'to', 'host'].join('-')
  rt.redactSecrets = value => value.replaceAll(savedSecret, '[hidden]')
  rt.publishDsBotIssue = async (botId, draft) => {
    writes.push({ botId, ...draft })
    return 'https://github.com/Fei-Craft/DS-Bot/issues/42'
  }
  const draft = await prepareIssue({ what: `Error in ${homedir()}/a with ${savedSecret}` })
  assert.match(draft.view.children[0].text, /Fei-Craft\/DS-Bot/)
  const action = draft.view.children.at(-1).id
  const tampered = await show('writer-now', { ...draft, title: 'Not the approved title' })
  assert.match(tampered.text, /draft changed or expired/)
  const wrongChat = await show('chief', draft)
  assert.match(wrongChat.text, /draft changed or expired/)
  assert.equal((await show('writer-now', draft)).concluded, true)
  assert.match((await show('writer-now', draft)).text, /draft changed or expired/)
  const pending = (await team()).views['writer-now']
  assert.equal(writes.length, 0)
  const reply = { sessionId: 'writer-now', viewId: pending.id, action, values: { confirmed: true } }
  assert.equal((await call('view-reply', { ...reply, viewId: 'stale' })).ok, false)
  assert.equal((await call('view-reply', { ...reply, values: { confirmed: 'yes' } })).ok, false)
  const answers = await Promise.all([call('view-reply', reply), call('view-reply', reply)])
  assert.equal(answers.filter(result => result.ok).length, 1)
  assert.deepEqual(answers.find(result => result.ok).value, { issueReportResult: 'Issue published: https://github.com/Fei-Craft/DS-Bot/issues/42' })
  assert.equal(writes.length, 1)
  const [{ botId, title, body }] = writes
  assert.equal(botId, 'writer')
  assert.equal(title, draft.title)
  assert.equal(pending.view.children[1].text, `\`\`\`\n${body}\n\`\`\``)
  assert.match(body, /Error in ~\/a with \[hidden\]/)
  assert.match(body, /### Diagnostics\n\nDS Bot: .+\n[\s\S]*OS: /)
  assert.ok(!JSON.stringify(draft).includes(savedSecret))
  const followup = sent.at(-1).message.content[0].text
  assert.equal(JSON.parse(followup).answers[0].values.confirmed, true)
  assert.match(replyText(followup), /Issue published: https:\/\/github\.com\/Fei-Craft\/DS-Bot\/issues\/42$/)
})

test('cancel, dismiss, a typed yes, and a plain confirmation card never publish an issue', async (t) => {
  const { call, emit, show, team, stop } = await start()
  t.after(stop)
  let writes = 0
  rt.publishDsBotIssue = async () => { writes += 1 }
  const approve = async (confirmed = true) => {
    const { id, view } = (await team()).views['writer-now']
    return { sessionId: 'writer-now', viewId: id, action: view.children.at(-1).id, values: { confirmed } }
  }
  const args = await prepareIssue()
  await show('writer-now', args)
  assert.equal((await call('view-reply', await approve(false))).ok, true)
  await show('writer-now', await prepareIssue())
  const dismissed = await approve()
  await call('dismiss-view', { sessionId: dismissed.sessionId })
  assert.equal((await call('view-reply', dismissed)).ok, false)
  await show('writer-now', await prepareIssue())
  const typed = await approve()
  emit('writer-now', 'user/message', { content: text('yes'), source: { kind: 'user' } })
  assert.equal((await call('view-reply', typed)).ok, false)
  await show('writer-now', { title: args.title, view: args.view })
  assert.equal((await call('view-reply', await approve())).ok, true)
  assert.equal(writes, 0)
})

test('an unconnected report returns a capped prefilled link, and a failed followup cannot replay approval', async (t) => {
  const { call, failFlush, show, team, stop } = await start()
  t.after(stop)
  const args = await prepareIssue({ what: '故障😀'.repeat(300) })
  const open = async () => {
    const { id, view } = (await team()).views['writer-now']
    return { sessionId: 'writer-now', viewId: id, action: view.children.at(-1).id, values: { confirmed: true } }
  }
  assert.equal((await show('writer-now', args)).concluded, true)
  const fallback = await call('view-reply', await open())
  assert.equal(fallback.ok, true)
  const link = fallback.value.issueReportResult.match(/https:\/\/\S+/)[0]
  assert.ok(link.length <= 4000)
  const url = new URL(link)
  assert.equal(url.origin + url.pathname, 'https://github.com/Fei-Craft/DS-Bot/issues/new')
  assert.equal(url.searchParams.get('template'), 'bug.yml')
  assert.equal(url.searchParams.get('title'), args.title)
  assert.match(url.searchParams.get('what'), /^(?:故障😀)+故?障?…$/)
  assert.equal(url.searchParams.get('steps'), '1. Open chat.\n2. Reload.')
  assert.match(url.searchParams.get('diagnostics'), /^DS Bot: .+\n[\s\S]*OS: /)
  assert.equal(url.searchParams.has('body'), false)
  assert.equal(url.searchParams.has('clean'), false)

  rt.publishDsBotIssue = async () => { throw new Error('Could not confirm whether GitHub accepted the issue') }
  await show('writer-now', await prepareIssue())
  const uncertain = await call('view-reply', await open())
  assert.match(uncertain.value.issueReportResult, /Check existing issues before submitting manually: https:\/\//)

  let writes = 0
  rt.publishDsBotIssue = async () => { writes += 1; return 'https://github.com/Fei-Craft/DS-Bot/issues/42' }
  await show('writer-now', await prepareIssue())
  const reply = await open()
  failFlush(new Error('could not flush'))
  assert.equal((await call('view-reply', reply)).ok, false)
  assert.equal((await call('view-reply', reply)).ok, false)
  assert.equal(writes, 1)
})

test('the capped fallback keeps a complete field when dropping its ellipsis makes it fit', async (t) => {
  const { call, show, team, stop } = await start()
  t.after(stop)
  rt.diagnostics.issueFacts = () => 'OS: mocked'
  const steps = 'x'.repeat(443) + 'turn automatic refresh off.'
  const args = await prepareIssue({ what: '故'.repeat(365) + 'x'.repeat(405), steps })
  assert.equal((await show('writer-now', args)).concluded, true)
  const { id, view } = (await team()).views['writer-now']
  const reply = await call('view-reply', {
    sessionId: 'writer-now', viewId: id, action: view.children.at(-1).id, values: { confirmed: true },
  })
  const link = reply.value.issueReportResult.match(/https:\/\/\S+/)[0]
  const url = new URL(link)
  assert.ok(link.length <= 4000)
  assert.match(url.searchParams.get('what'), /…$/)
  assert.equal(url.searchParams.get('steps'), steps)
})

test('someone else’s home paths are redacted from the public preview and manual report', async (t) => {
  const { call, show, team, stop } = await start()
  t.after(stop)
  const args = await prepareIssue({
    title: 'Could not open /Users/Shared/Documents/notes.txt from /Users/Shared.',
    what: 'Reload fails in /home/user/work/project (/home/user) and file://localhost/Users/Shared/notes.txt',
    diagnostics: 'Windows failed in C:\\Users\\John Smith\\AppData\\x.log\nProfile: C:\\Users\\Jane Doe',
  })
  assert.equal(args.title, 'Could not open ~/Documents/notes.txt from ~.')
  assert.match(args.view.children[1].text, /Reload fails in ~\/work\/project \(~\) and ~\/notes\.txt/)
  assert.match(args.view.children[1].text, /Windows failed in ~\/AppData\\x\.log\nProfile: ~\n/)
  assert.equal((await show('writer-now', args)).concluded, true)
  const { id, view } = (await team()).views['writer-now']
  const reply = await call('view-reply', {
    sessionId: 'writer-now', viewId: id, action: view.children.at(-1).id, values: { confirmed: true },
  })
  const url = new URL(reply.value.issueReportResult.match(/https:\/\/\S+/)[0])
  assert.equal(url.searchParams.get('title'), args.title)
  assert.equal(url.searchParams.get('what'), 'Reload fails in ~/work/project (~) and ~/notes.txt')
  assert.match(url.searchParams.get('diagnostics'), /Windows failed in ~\/AppData\\x\.log\nProfile: ~$/)
})

test('issue report redaction preserves prose after bare Windows homes', async (t) => {
  const { call, show, team, stop } = await start()
  t.after(stop)
  const args = await prepareIssue({
    what: 'Could not open C:\\Users\\Jane Doe and more text',
    steps: 'Open C:\\Users\\Jane Doe but keep the log. Then open "C:\\Users\\Research and Development".',
    diagnostics: 'Failed at "C:\\Users\\Jane (and Doe)" and (C:\\Users\\Jane and Doe).',
  })
  const what = 'Could not open ~ and more text'
  const steps = 'Open ~ but keep the log. Then open "~".'
  const diagnostics = 'Failed at "~)" and (~).'
  assert.ok(args.view.children[1].text.includes(what))
  assert.ok(args.view.children[1].text.includes(steps))
  assert.ok(args.view.children[1].text.includes(diagnostics))
  assert.equal((await show('writer-now', args)).concluded, true)
  const { id, view } = (await team()).views['writer-now']
  const reply = await call('view-reply', {
    sessionId: 'writer-now', viewId: id, action: view.children.at(-1).id, values: { confirmed: true },
  })
  const url = new URL(reply.value.issueReportResult.match(/https:\/\/\S+/)[0])
  assert.equal(url.searchParams.get('what'), what)
  assert.equal(url.searchParams.get('steps'), steps)
  assert.ok(url.searchParams.get('diagnostics').endsWith(diagnostics))
})

test('issue report redaction hides both bare Windows homes on the same line', async (t) => {
  const { call, show, team, stop } = await start()
  t.after(stop)
  const what = [
    'C:\\Users\\Jane Doe then C:\\Users\\Bob Ray or so',
    'C:\\Users\\Jane Doe and C:\\Users\\Bob Ray',
    '(C:\\Users\\Jane Doe then C:\\Users\\Bob Ray)',
    'C:\\Users\\Jane Doe and more text',
    'C:\\Users\\Jane Doe.',
    'C:\\Users\\John Smith\\AppData',
  ].join('\n')
  const expected = ['~ ~ or so', '~ ~', '(~ ~)', '~ and more text', '~.', '~/AppData'].join('\n')
  const args = await prepareIssue({ what })
  assert.ok(args.view.children[1].text.includes(expected))
  assert.equal((await show('writer-now', args)).concluded, true)
  const { id, view } = (await team()).views['writer-now']
  const reply = await call('view-reply', {
    sessionId: 'writer-now', viewId: id, action: view.children.at(-1).id, values: { confirmed: true },
  })
  const url = new URL(reply.value.issueReportResult.match(/https:\/\/\S+/)[0])
  assert.equal(url.searchParams.get('what'), expected)
})

test('issue report redaction preserves the destination of a failed rename', async (t) => {
  const { stop } = await start()
  t.after(stop)
  const messages = [
    "rename '/Users/Shared' -> '/opt/notes.txt'",
    'rename /home/user -> /opt/notes.txt',
    'rename "C:\\Users\\Public" -> "D:\\data\\notes.txt"',
    'rename C:\\Users\\Public -> D:\\data\\notes.txt',
  ]
  const args = await prepareIssue({ what: messages.join('\n') })
  const expected = [
    "rename '~' -> '/opt/notes.txt'",
    'rename ~ -> /opt/notes.txt',
    'rename "~" -> "D:\\data\\notes.txt"',
    'rename ~ -> D:\\data\\notes.txt',
  ]
  assert.ok(args.view.children[1].text.includes(expected.join('\n')))
})

test('show_view permits display, choice and typed views in IM-origin groups', async (t) => {
  const { emit, show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })

  const group = await show('writer-group', { title: 'Pick', view: CHOICES })
  assert.equal(group.text, 'View cards only work in your own chat. In a group, ask in your message instead.')
  assert.equal(group.concluded, false)
  rt.roomHasImOrigin = () => true
  const interactiveGroup = await show('writer-group', { title: 'Pick', view: CHOICES })
  assert.match(interactiveGroup.text, /user's answer arrives/)
  assert.equal(interactiveGroup.concluded, true)
  assert.ok(rt.state.views['writer-group'])
  const typedGroup = await show('writer-group', { title: 'Details', view: { type: 'form', id: 'details', fields: [{ id: 'name', label: 'Name' }] } })
  assert.match(typedGroup.text, /user's answer arrives/)
  assert.equal(typedGroup.concluded, true)
  const multiGroup = await show('writer-group', { title: 'Several', view: { ...CHOICES, multi: true } })
  assert.match(multiGroup.text, /user's answer arrives/)
  assert.equal(multiGroup.concluded, true)
  delete rt.state.views['writer-group']
  const displayGroup = await show('writer-group', { title: 'Meter', view: METER })
  assert.equal(displayGroup.text, 'The view is on screen.')
  assert.equal(displayGroup.concluded, false)
  assert.equal(rt.state.views['writer-group'], undefined)
  assert.match(rt.roomOf('r1').log.at(-1).text, /70%/)
  assert.match((await show('writer-group', { title: 'Meter', view: METER, report_issue: 'draft' })).text, /Issue reports only work in your own chat/)
  const stranger = await show('outsider', { title: 'Pick', view: CHOICES })
  assert.match(stranger.text, /^Only Bots on the team can use show_view\. Use ask_user_question if it is available in this session, or ask the user in your reply\.$/)
  assert.equal(stranger.concluded, false)

  const waiting = await show('writer-now', { title: 'Meter', view: METER, await_reply: true })
  assert.equal(waiting.text, 'This view has nothing to submit; call show_view with await_reply: false.')
  assert.equal(waiting.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  // An interactive card cannot be told not to wait: refused, nothing stored.
  const skipped = await show('writer-now', { title: 'Pick', view: CHOICES, await_reply: false })
  assert.equal(skipped.text, 'This view has controls to submit, so it waits for the user\'s answer; call show_view without await_reply: false.')
  assert.equal(skipped.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  // `__proto__` is no id: the answer object would lose the value to its prototype.
  const protoCall = await show('writer-now', { title: 'Pick', view: { ...CHOICES, id: '__proto__' } })
  assert.equal(protoCall.text, 'view.id: "__proto__" cannot be an id')
  const protoField = await show('writer-now', { title: 'Ask', view: { type: 'form', id: 'ask', fields: [{ id: '__proto__', label: 'Name' }] } })
  assert.equal(protoField.text, 'view.fields[0].id: "__proto__" cannot be an id')
  assert.equal((await team()).views['writer-now'], undefined)

  const shown = await show('writer-now', { title: 'Meter', view: METER })
  assert.equal(shown.text, 'The view is on screen.')
  assert.equal(shown.concluded, false)
  assert.equal((await team()).views['writer-now'], undefined)

  // A question card and a view card in the same chat do not replace each other.
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  const asked = await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal(asked.text, 'The view is on screen; the user\'s answer arrives as their next message.')
  assert.equal(asked.concluded, true)
  const open = await team()
  assert.equal(open.questions['writer-now'].question, 'Which name?')
  assert.equal(open.views['writer-now'].title, 'Pick')
  assert.equal(open.views['writer-now'].callId, 'call-1')
  assert.equal(typeof open.views['writer-now'].id, 'string')
  assert.equal(typeof open.views['writer-now'].askedAt, 'number')
  assert.deepEqual(open.views['writer-now'].view, CHOICES)

  // A hidden Bot-to-Bot turn keeps both the card and its call id.
  emit('writer-now', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('writer-now', 'turn/start', { turn: 2 })
  emit('writer-now', 'user/message', { content: text('[Message from Chief]\nAsk them'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  const hidden = await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-hidden')
  assert.equal(hidden.concluded, true)
  assert.equal((await team()).views['writer-now'].callId, 'call-hidden')
  assert.equal((await team()).views['writer-now'].title, 'Pick')

  const body = JSON.stringify(METER)
  const room = VIEW_BYTE_LIMIT - viewBytes('', METER)
  const exact = await show('writer-now', { title: 'x'.repeat(room), view: METER, await_reply: false })
  assert.equal(exact.text, 'The view is on screen.')
  const over = await show('writer-now', { title: `${'x'.repeat(room)}y`, view: METER })
  assert.equal(over.text, `The view is ${viewBytes(`${'x'.repeat(room)}y`, METER)} bytes; the limit is ${VIEW_BYTE_LIMIT}.`)
  assert.equal(over.concluded, false)
  assert.equal((await team()).views['writer-now'].title, 'Pick')
  assert.ok(body.length > 0)
})

test('view-reply claims the card, refuses a stale or invalid answer, and restores the card when queueing fails', async (t) => {
  const { show, call, team, sent, failFlush, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Keep me', options: [{ label: 'Yes' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-view')
  const pending = (await team()).views['writer-now']

  const stale = await call('view-reply', { sessionId: 'writer-now', viewId: 'gone', action: 'pick', values: { selected: ['A'] } })
  assert.equal(stale.ok, false)
  assert.equal(stale.error.code, 'bot/stale')
  assert.equal(stale.error.message, 'This view is no longer open')
  assert.equal((await team()).views['writer-now'].id, pending.id)

  const invalid = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: [] } })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'bot/invalid')
  assert.match(invalid.error.message, /select at least one option/)
  assert.equal((await team()).views['writer-now'].id, pending.id)
  assert.equal(sent.length, 0)

  failFlush(new Error('flush failed'))
  const failed = await call('view-reply', { sessionId: 'writer', viewId: pending.id, action: 'pick', values: { selected: ['B', 'A'] } })
  assert.equal(failed.ok, false)
  assert.match(failed.error.message, /flush failed/)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].options?.idempotencyKey, `card:view:writer-now:${pending.id}`)
  assert.equal((await team()).views['writer-now'].id, pending.id)
  sent.length = 0

  failFlush(undefined)
  // A Bot id, and an earlier part, both mean the current part.
  const answered = await call('view-reply', { sessionId: 'writer-old', viewId: pending.id, action: 'pick', values: { selected: ['B', 'nope'] } })
  assert.equal(answered.ok, true)
  assert.equal((await team()).views['writer-now'], undefined)
  // The question card is a different store; answering the view does not claim it.
  assert.equal((await team()).questions['writer-now'].question, 'Keep me')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].options?.idempotencyKey, `card:view:writer-now:${pending.id}`)
  assert.equal(sent[0].sessionId, 'writer-now')
  const message = sent[0].message
  assert.equal(message.source.kind, 'user-question-reply')
  assert.equal(message.source.callId, 'call-view')
  assert.equal(message.source.outcome, 'answered')
  const payload = JSON.parse(message.content[0].text)
  assert.equal(payload.kind, 'answer_to_pending_view')
  assert.equal(payload.tool, 'show_view')
  assert.deepEqual(payload.answers, [{ id: pending.id, action: 'pick', values: { selected: ['B'] } }])
  assert.equal(payload.views[0].title, 'Pick')
  assert.deepEqual(payload.views[0].view, CHOICES)

  const again = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })
  assert.equal(again.error.message, 'This view is no longer open')
})

test('dismiss-view drops the open view, keeps it as a closed card, and leaves a question card alone', async (t) => {
  const { show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Keep me', options: [{ label: 'Yes' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  const open = await team()
  assert.equal(open.views['writer-now'], undefined)
  assert.equal(open.questions['writer-now'].question, 'Keep me')
  assert.deepEqual(open.closedCards, { 'writer-now': { 'call-1': 'dismissed' } })
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  assert.equal((await call('dismiss-question', { sessionId: 'writer-now' })).ok, true)
  assert.deepEqual((await team()).closedCards, { 'writer-now': { 'call-1': 'dismissed', 'q-call': 'dismissed' } })
})

test('a view shown over one still open closes the earlier view instead of dropping it (#2172)', async (t) => {
  const { show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'v-first')
  await show('writer-now', { title: 'Pick again', view: CHOICES }, 'v-second')
  const open = await team()
  assert.equal(open.views['writer-now'].callId, 'v-second')
  assert.deepEqual(open.closedCards, { 'writer-now': { 'v-first': 'dismissed' } })
})

test('an answered view is not kept as a closed card: its reply message carries it', async (t) => {
  const { show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await show('writer-now', { title: 'Pick', view: CHOICES })
  const pending = (await team()).views['writer-now']
  assert.equal((await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })).ok, true)
  assert.deepEqual((await team()).closedCards, {})
})

test('a user message drops the open question and the open view together', async (t) => {
  const { emit, show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-call', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES })
  assert.equal((await team()).questions['writer-now'].question, 'Which name?')
  assert.equal((await team()).views['writer-now'].title, 'Pick')
  emit('writer-now', 'user/message', { content: text('never mind'), source: { kind: 'user' } })
  const open = await team()
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  // Both cards stay in the chat as answered by that message; nothing stays in a dock store.
  assert.deepEqual(open.closedCards, { 'writer-now': { 'q-call': 'replied', 'call-1': 'replied' } })
  assert.equal(open.closedViews, undefined)
})

test('a hidden-turn card closes into closedCards at its call, never into a dock record', async (t) => {
  const { emit, show, call, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  emit('writer-now', 'turn/start', { turn: 1 })
  emit('writer-now', 'user/message', { content: text('[Message from Chief]\nAsk them'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } })
  await rt.teamTools.find(d => d.name === 'ask_user').execute(
    { question: 'Which name?', options: [{ label: 'Lookout' }] },
    { agent: { id: 'writer-now' }, callId: 'q-hidden', concludeTurn() {} },
  )
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'v-hidden')
  emit('writer-now', 'user/message', { content: text('never mind'), source: { kind: 'user' } })
  let open = await team()
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  assert.deepEqual(open.closedCards, { 'writer-now': { 'q-hidden': 'replied', 'v-hidden': 'replied' } })
  assert.equal(open.closedViews, undefined)

  await show('writer-now', { title: 'Next', view: CHOICES }, 'v-hidden-2')
  assert.equal((await call('dismiss-view', { sessionId: 'writer-now' })).ok, true)
  open = await team()
  assert.equal(open.views['writer-now'], undefined)
  assert.equal(open.closedCards['writer-now']['v-hidden-2'], 'dismissed')
})

test('show_view measures the bytes the model sent, before unwrapping the provider encoding', async (t) => {
  const { show, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  // Nested { item: ... } wrappers all disappear in normalization: measured after
  // unwrapping this card would pass with a fraction of the bytes it was sent with.
  let children = [{ type: 'text', text: 'x' }]
  while (viewBytes('', { type: 'stack', children }) <= VIEW_BYTE_LIMIT) children = { item: children }
  const wrapped = { type: 'stack', children }
  assert.ok(viewBytes('Meter', normalizeView(wrapped)) < VIEW_BYTE_LIMIT)
  const over = await show('writer-now', { title: 'Meter', view: wrapped, await_reply: false })
  assert.equal(over.text, `The view is ${viewBytes('Meter', wrapped)} bytes; the limit is ${VIEW_BYTE_LIMIT}.`)
  assert.equal(over.concluded, false)
})

test('a card carried from an earlier part records its close on the part that asked it, and legacy closedViews is dropped', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-legacy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    questions: { 'writer-now': { id: 'q1', callId: 'q-old', callSessionId: 'writer-old', question: 'Keep me', options: [{ label: 'Yes' }], askedAt: 1 } },
    views: { 'writer-now': { id: 'v1', callId: 'v-old', callSessionId: 'writer-old', title: 'First', view: CHOICES, askedAt: 1 } },
    closedViews: { 'writer-now': { id: 'stale', title: 'Stuck', closed: 'replied' } },
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup() {} } }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const host = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  let open = (await call('state')).value
  assert.equal(open.closedViews, undefined)
  assert.equal('closedViews' in host.state, false)
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'writer-now' }, { type: 'user/message', seq: 1, data: { content: text('never mind'), source: { kind: 'user' } } })
  }
  open = (await call('state')).value
  assert.equal(open.questions['writer-now'], undefined)
  assert.equal(open.views['writer-now'], undefined)
  assert.deepEqual(open.closedCards, { 'writer-old': { 'q-old': 'replied', 'v-old': 'replied' } })
})

test('show_view closes an earlier-segment card as dismissed even when the new card reuses the same callId', async (t) => {
  const { show, team, stop } = await start()
  t.after(stop)
  await rt.teamTools.find(d => d.name === 'list_bots').execute({}, { agent: { id: 'chief' } })
  rt.state.views['writer-now'] = {
    id: 'v-carried',
    callId: 'v-dup',
    callSessionId: 'writer-old',
    title: 'Old View',
    view: CHOICES,
    askedAt: 1,
  }
  await show('writer-now', { title: 'New View', view: CHOICES }, 'v-dup')
  const open = await team()
  assert.equal(open.views['writer-now'].title, 'New View')
  assert.deepEqual(open.closedCards, { 'writer-old': { 'v-dup': 'dismissed' } })

  // Same-segment same-callId re-entry must NOT dismiss itself.
  await show('writer-now', { title: 'New View Again', view: CHOICES }, 'v-dup')
  assert.equal((await team()).closedCards['writer-now'], undefined)
})

test('displayItems emits a pending show_view inline for visible turns, and omits hidden-turn or rolled-over pending views', async (t) => {
  const eventsByPart = {
    'writer-now': [
      { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } },
      { seq: 2, time: 1001, type: 'user/message', data: { content: text('Show options'), source: { kind: 'user' } } },
      { seq: 3, time: 1002, type: 'tool/call', data: { name: 'show_view', callId: 'call-visible', arguments: { title: 'Pick', view: CHOICES } } },
      { seq: 4, time: 1003, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
      { seq: 5, time: 2000, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, time: 2001, type: 'user/message', data: { content: text('[Message from Chief]\nAsk privately'), source: { kind: 'bot', role: 'request', senderSessionId: 'chief', senderName: 'Chief', exchangeId: 'x1', hop: 0 } } },
      { seq: 7, time: 2002, type: 'tool/call', data: { name: 'show_view', callId: 'call-hidden', arguments: { title: 'Hidden', view: CHOICES } } },
    ],
  }
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-views-inline-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    ...TEAM,
    exchangeTurns: { 'writer-now': [2] },
    views: { 'writer-now': { id: 'v-vis', callId: 'call-visible', callSeq: 3, title: 'Pick', view: CHOICES, askedAt: 1002 } },
  }))
  const ctx = fakeContext()
  Object.assign(ctx, {
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {}, unarchiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async sessionId => ({ agent: { session: { id: sessionId }, followup() {} } }),
      selectModel: async () => {},
      page: async ({ address }) => ({
        records: (eventsByPart[address.sessionId] ?? []).map(event => ({ event })),
      }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const host = createRuntime(ctx, { home })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const call = async (endpoint, payload = {}) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()

  // Visible turn: pending view appears inline at its call site with turn stamped,
  // and show_view is excluded from stepsItems so no stray tool-step row sits above it.
  const first = (await call('chat', { botId: 'writer', steps: true })).value
  const inline = first.items.filter(item => item.kind === 'view')
  assert.equal(inline.length, 1)
  assert.equal(inline[0].id, 'v-vis')
  assert.equal(inline[0].callId, 'call-visible')
  assert.equal(inline[0].pending, true)
  assert.equal(inline[0].turn, 1)
  assert.equal(inline[0].title, 'Pick')
  assert.equal(first.items.filter(item => item.kind === 'steps').length, 0)

  // Dismissing the pending view replaces the inline view with a closed card.
  await call('dismiss-view', { sessionId: 'writer-now' })
  const afterDismiss = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterDismiss.items.filter(item => item.kind === 'view').length, 0)
  const closedRows = afterDismiss.items.filter(item => item.kind === 'closed')
  assert.equal(closedRows.length, 1)
  assert.equal(closedRows[0].closed, 'dismissed')
  assert.equal(closedRows[0].title, 'Pick')

  // Answering a pending view removes the inline pending view and emits the answer row.
  delete host.state.closedCards?.['writer-now']
  delete host.state.closedCardSeqs?.['writer-now']
  host.state.views['writer-now'] = { id: 'v-vis', callId: 'call-visible', callSeq: 3, title: 'Pick', view: CHOICES, askedAt: 1002 }
  const sentFollowups = []
  ctx.sessionController.resolveAgent = async sessionId => ({
    agent: { session: { id: sessionId }, followup: msg => sentFollowups.push(msg) },
  })
  const replied = await call('view-reply', { sessionId: 'writer-now', viewId: 'v-vis', action: 'pick', values: { selected: ['A'] } })
  assert.equal(replied.ok, true)
  assert.equal(sentFollowups.length, 1)
  eventsByPart['writer-now'].push({
    seq: 8,
    time: 1005,
    type: 'user/message',
    data: { content: sentFollowups[0].content, source: sentFollowups[0].source },
  })
  const afterReply = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterReply.items.filter(item => item.kind === 'view').length, 0)
  const answerRows = afterReply.items.filter(item => item.kind === 'answer')
  assert.equal(answerRows.length, 1)
  assert.equal(answerRows[0].views?.[0]?.id, 'v-vis')

  // Refused / invalid show_view calls emit no row at all.
  eventsByPart['writer-now'].push({
    seq: 9,
    time: 1006,
    type: 'tool/call',
    data: { name: 'show_view', callId: 'call-bad', arguments: { title: 'Bad', view: { type: 'unknown-widget' } } },
  })
  const afterBad = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterBad.items.filter(item => item.kind === 'view').length, 0)

  // Hidden turn: pending view must NOT be emitted into the transcript (stays in Dock).
  host.state.views['writer-now'] = { id: 'v-hid', callId: 'call-hidden', callSeq: 7, title: 'Hidden', view: CHOICES, askedAt: 2002 }
  const second = (await call('chat', { botId: 'writer' })).value
  assert.equal(second.items.filter(item => item.kind === 'view').length, 0)

  // Rolled-over card from an earlier part: must NOT match the current part's transcript.
  host.state.views['writer-now'] = { id: 'v-roll', callId: 'call-visible', callSeq: 3, callSessionId: 'writer-old', title: 'Rolled', view: CHOICES, askedAt: 3000 }
  const third = (await call('chat', { botId: 'writer' })).value
  assert.equal(third.items.filter(item => item.kind === 'view').length, 0)

  // Reused short callId ("call_0") across turns: callSeq pins pending projection to the exact
  // tool/call event so an earlier display view with the same callId is never hijacked.
  eventsByPart['writer-now'].push(
    { seq: 10, time: 4000, type: 'turn/start', data: { turn: 3 } },
    { seq: 11, time: 4001, type: 'tool/call', data: { name: 'show_view', callId: 'call_0', arguments: { title: 'Metric', view: METER } } },
    { seq: 12, time: 4002, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } },
    { seq: 13, time: 5000, type: 'turn/start', data: { turn: 4 } },
    { seq: 14, time: 5001, type: 'tool/call', data: { name: 'show_view', callId: 'call_0', arguments: { title: 'Pick again', view: CHOICES } } },
  )
  // Real show_view execution after turns.js observes tool/call records callSeq automatically.
  await ctx.emitAsync('agent/created', { agent: ctx.scopeAgent('writer-now') })
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    if (listener.length >= 2) listener({ id: 'writer-now' }, eventsByPart['writer-now'].at(-2))
    if (listener.length >= 2) listener({ id: 'writer-now' }, eventsByPart['writer-now'].at(-1))
  }
  await host.teamTools.find(d => d.name === 'show_view').execute(
    { title: 'Pick again', view: CHOICES },
    { agent: { id: 'writer-now' }, callId: 'call_0', concludeTurn() {} },
  )
  assert.equal(host.state.views['writer-now']?.callSeq, 14)
  const reused = (await call('chat', { botId: 'writer' })).value.items.filter(item => item.kind === 'view')
  assert.equal(reused.length, 2)
  assert.equal(reused[0].title, 'Metric')
  assert.equal(reused[0].pending, undefined)
  assert.equal(reused[1].title, 'Pick again')
  assert.equal(reused[1].pending, true)
  assert.equal(reused[1].seq, 14)

  // Legacy persisted pending view without callSeq: never hijacks historical rows (falls back to Dock).
  delete host.state.views['writer-now'].callSeq
  const legacy = (await call('chat', { botId: 'writer' })).value.items.filter(item => item.kind === 'view')
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].title, 'Metric')
  assert.equal(legacy[0].pending, undefined)

  // Dismissing a sequenced call_0 records closedCardSeqs under call_0@14 so a subsequent
  // reused call_0 at seq 16 (even a legacy pending record without callSeq) is never rendered as closed.
  host.state.views['writer-now'].callSeq = 14
  await call('dismiss-view', { sessionId: 'writer-now' })
  assert.equal(host.state.closedCardSeqs['writer-now']?.['call_0@14'], 'dismissed')
  eventsByPart['writer-now'].push(
    { seq: 15, time: 6000, type: 'turn/start', data: { turn: 5 } },
    { seq: 16, time: 6001, type: 'tool/call', data: { name: 'show_view', callId: 'call_0', arguments: { title: 'Still pending', view: CHOICES } } },
  )
  host.state.views['writer-now'] = { id: 'v-leg2', callId: 'call_0', title: 'Still pending', view: CHOICES, askedAt: 6001 }
  const afterSeqDismiss = (await call('chat', { botId: 'writer' })).value
  const closedAfterSeq = afterSeqDismiss.items.filter(item => item.kind === 'closed')
  assert.equal(closedAfterSeq.length, 1)
  assert.equal(closedAfterSeq[0].title, 'Pick again')

  // Legacy un-sequenced closedCards for call_0 + legacy pending view reusing call_0:
  // ambiguous legacy closed outcome is suppressed so the pending Dock card is never contradicted.
  delete host.state.closedCardSeqs['writer-now']
  const afterLegacyAmbiguous = (await call('chat', { botId: 'writer' })).value
  assert.equal(afterLegacyAmbiguous.items.filter(item => item.kind === 'closed').length, 0)
})

test('view-reply restores the card when sessions.flush() returns false, and a consumed PUBLISH_ISSUE is not restored', async (t) => {
  const { ctx, call, show, team, sent, stop } = await start()
  t.after(stop)
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-view')
  const pending = (await team()).views['writer-now']

  ctx.sessions.flush = async () => false
  const failed = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })
  assert.equal(failed.ok, false)
  assert.match(failed.error.message, /flush/i)
  assert.equal(sent.length, 1, 'view reply was enqueued before flush returned false')
  assert.equal((await team()).views['writer-now'].id, pending.id, 'failed flush must restore the pending view')

  ctx.sessions.flush = async () => true
  const answered = await call('view-reply', { sessionId: 'writer-now', viewId: pending.id, action: 'pick', values: { selected: ['A'] } })
  assert.equal(answered.ok, true)
  assert.equal((await team()).views['writer-now'], undefined)
  sent.length = 0

  let writes = 0
  rt.publishDsBotIssue = async () => {
    writes += 1
    return 'https://github.com/Fei-Craft/DS-Bot/issues/42'
  }
  const draft = await prepareIssue()
  assert.equal((await show('writer-now', draft)).concluded, true)
  const issuePending = (await team()).views['writer-now']
  const resolvedWaits = []
  const issueWait = {
    waitId: 'wt-view-issue',
    workId: 'fg-writer-now',
    kind: 'user_question',
    status: 'open',
    targetId: `view:${issuePending.id}`,
    required: true,
  }
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    findUserQuestionWaitsByCard: ({ cardId }) => (cardId === issuePending.id && issueWait.status === 'open' ? [issueWait] : []),
    getWork: workId => (workId === issueWait.workId ? { workId: issueWait.workId, kind: 'foreground', status: 'waiting' } : undefined),
    getForegroundWork: () => undefined,
    transaction: fn => fn(),
    resolveWait: ({ waitId, status, resolution }) => {
      resolvedWaits.push({ waitId, status, resolution })
      issueWait.status = status
    },
    listWaits: () => [],
    listInbox: () => [],
  })
  const issueReply = {
    sessionId: 'writer-now',
    viewId: issuePending.id,
    action: draft.view.children.at(-1).id,
    values: { confirmed: true },
  }
  ctx.sessions.flush = async () => false
  let issueFailed
  try {
    issueFailed = await call('view-reply', issueReply)
  } finally {
    rt.existingCoordDb = previousExistingCoordDb
  }
  assert.equal(issueFailed.ok, false)
  assert.match(issueFailed.error.message, /flush/i)
  assert.equal(writes, 1, 'PUBLISH_ISSUE already ran before the failed flush')
  assert.equal((await team()).views['writer-now'], undefined, 'a consumed PUBLISH_ISSUE view must not be restored')
  assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-view-issue'], 'a consumed PUBLISH_ISSUE still resolves its coord wait when flush fails')
  assert.equal(issueWait.status, 'resolved')
  const retry = await call('view-reply', issueReply)
  assert.equal(retry.ok, false)
  assert.equal(retry.error.code, 'bot/stale')
  assert.equal(writes, 1)
})

test('a consumed PUBLISH_ISSUE wait stays open when publishing throws before any reply is enqueued', async (t) => {
  const { call, show, team, sent, stop } = await start()
  t.after(stop)
  const draft = await prepareIssue()
  assert.equal((await show('writer-now', draft)).concluded, true)
  const issuePending = (await team()).views['writer-now']
  const resolvedWaits = []
  const issueWait = {
    waitId: 'wt-view-publish-error',
    workId: 'fg-writer-now',
    kind: 'user_question',
    status: 'open',
    targetId: `view:${issuePending.id}`,
    required: true,
  }
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    findUserQuestionWaitsByCard: ({ cardId }) => (cardId === issuePending.id && issueWait.status === 'open' ? [issueWait] : []),
    getWork: workId => (workId === issueWait.workId ? { workId: issueWait.workId, kind: 'foreground', status: 'waiting' } : undefined),
    getForegroundWork: () => undefined,
    transaction: fn => fn(),
    resolveWait: ({ waitId, status, resolution }) => {
      resolvedWaits.push({ waitId, status, resolution })
      issueWait.status = status
    },
    listWaits: () => [],
    listInbox: () => [],
  })
  const originalSettleIssueReport = rt.settleIssueReport
  let settleCalls = 0
  rt.settleIssueReport = async () => {
    settleCalls += 1
    throw Object.assign(new Error('publish failed before reply'), { code: 'issue/publish-failed' })
  }
  let reply
  try {
    reply = await call('view-reply', {
      sessionId: 'writer-now',
      viewId: issuePending.id,
      action: draft.view.children.at(-1).id,
      values: { confirmed: true },
    })
  } finally {
    rt.existingCoordDb = previousExistingCoordDb
    rt.settleIssueReport = originalSettleIssueReport
  }
  assert.equal(reply.ok, false)
  assert.match(reply.error.message, /publish failed before reply/)
  assert.equal(settleCalls, 1)
  assert.equal(sent.length, 0, 'no reply message was enqueued before the publish threw')
  assert.equal(resolvedWaits.length, 0, 'the wait must stay open when publishing throws before any reply is delivered')
  assert.equal(issueWait.status, 'open')
  assert.equal((await team()).views['writer-now'], undefined, 'the consumed card is not restored')
})

test('IM view flush failure keeps the claim without saving or settling until user/message confirms', async (t) => {
  const { home, ctx, emit, show, team, sent, stop } = await start()
  t.after(stop)
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-view')
  const pending = (await team()).views['writer-now']
  const requestId = `im:telegram:c1:action:bot1:act-v-${pending.id}`
  const resolvedWaits = []
  const viewWait = {
    waitId: 'wt-im-view',
    workId: 'fg-writer-now',
    kind: 'user_question',
    status: 'open',
    targetId: `view:${pending.id}`,
    required: true,
  }
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    findUserQuestionWaitsByCard: ({ cardId }) => (cardId === pending.id && viewWait.status === 'open' ? [viewWait] : []),
    getWork: workId => (workId === viewWait.workId ? { workId: viewWait.workId, kind: 'foreground', status: 'waiting' } : undefined),
    getForegroundWork: () => undefined,
    transaction: fn => fn(),
    resolveWait: ({ waitId, status, resolution }) => {
      resolvedWaits.push({ waitId, status, resolution })
      viewWait.status = status
    },
    listWaits: () => [],
    listInbox: () => [],
  })
  let restoredCoordDb = false
  const restoreCoordDb = () => {
    if (restoredCoordDb) return
    restoredCoordDb = true
    rt.existingCoordDb = previousExistingCoordDb
  }
  t.after(restoreCoordDb)

  ctx.sessions.flush = async () => false
  const originalSave = rt.save
  let saveCalls = 0
  rt.save = async () => {
    saveCalls += 1
    throw new Error('simulated save failure while the session flush is false')
  }
  let failure
  try {
    failure = await rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, requestId).then(() => null, error => error)
  } finally {
    rt.save = originalSave
  }
  assert.equal(failure?.code, 'session/flush-failed')
  assert.equal(failure?.delivered, true)
  assert.equal(failure?.durable, false, 'a failing save must not mask durable: false')
  assert.equal(failure?.sessionId, 'writer-now')
  assert.equal(saveCalls, 0, 'the failed flush catch must not save the card deletion')
  assert.equal(rt.state.views['writer-now'], undefined, 'the in-memory claim is kept while the flush is unconfirmed')
  const duplicate = await rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, requestId).then(() => null, error => error)
  assert.equal(duplicate?.code, 'bot/stale', 'the in-memory claim refuses a same-process double click')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].options?.idempotencyKey, requestId)
  const onDisk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(onDisk.views['writer-now'].id, pending.id, 'state.json keeps the open view for crash recovery')
  assert.equal(resolvedWaits.length, 0, 'the user_question wait stays open until confirmation')
  assert.equal(viewWait.status, 'open')

  let confirmedSave
  const confirmedSaved = new Promise((resolve, reject) => { confirmedSave = { resolve, reject } })
  const savedBeforeConfirm = rt.save
  rt.save = async (...args) => {
    try {
      const result = await savedBeforeConfirm.apply(rt, args)
      confirmedSave.resolve()
      return result
    } catch (error) {
      confirmedSave.reject(error)
      throw error
    }
  }
  try {
    ctx.sessions.flush = async () => true
    emit('writer-now', 'user/message', { content: text('A'), source: { kind: 'user', rpcId: requestId } })
    await confirmedSaved
    assert.equal(viewWait.status, 'resolved', 'the observed user/message settles the pending wait')
    assert.deepEqual(resolvedWaits.map(item => item.waitId), ['wt-im-view'])
  } finally {
    rt.save = savedBeforeConfirm
    restoreCoordDb()
  }
  const savedAfterConfirm = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(savedAfterConfirm.views['writer-now'], undefined, 'the confirmed IM answer persists the card deletion')
})

test('concurrent rt.save() while IM answerView is awaiting ensureCapabilities or flush preserves view on disk', async (t) => {
  const { home, ctx, show, team, stop } = await start()
  t.after(stop)
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-view-inflight')
  const pending = (await team()).views['writer-now']
  const requestId = `im:telegram:c1:action:bot1:act-v-inflight-${pending.id}`

  // 1) Park during ensureCapabilities (before resolveAgent / followup): concurrent rt.save() preserves view,
  // and failure rolls back both state.views and the pending claim.
  let ensureEntered
  const enteredEnsure = new Promise(resolve => { ensureEntered = resolve })
  let finishEnsure
  const ensureGate = new Promise((resolve, reject) => { finishEnsure = { resolve, reject } })
  const originalEnsure = rt.ensureCapabilities
  rt.ensureCapabilities = async () => {
    ensureEntered()
    return ensureGate
  }
  t.after(() => { rt.ensureCapabilities = originalEnsure })

  const failingAttempt = rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, requestId)
  await enteredEnsure
  assert.equal(rt.state.views['writer-now'], undefined, 'view is claimed in memory before ensureCapabilities resolves')
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now']?.id, pending.id,
    'concurrent rt.save() during ensureCapabilities must preserve the unconfirmed view on disk')

  finishEnsure.reject(new Error('ensure failed'))
  await assert.rejects(() => failingAttempt, /ensure failed/)
  rt.ensureCapabilities = originalEnsure
  assert.equal(rt.state.views['writer-now']?.id, pending.id, 'failed pre-followup attempt restores view in memory')
  assert.equal(await rt.confirmImCardClaim(requestId, { sessionId: 'writer-now' }), undefined, 'failed pre-followup attempt forgets claim')

  // 2) Park during flushReplySession: concurrent rt.save() preserves view, then success drops it cleanly.
  let flushEntered
  const enteredFlush = new Promise(resolve => { flushEntered = resolve })
  let finishFlush
  const flushGate = new Promise(resolve => { finishFlush = resolve })
  const originalFlush = ctx.sessions.flush
  ctx.sessions.flush = async () => {
    flushEntered()
    return flushGate
  }
  t.after(() => { ctx.sessions.flush = originalFlush })

  const succeedingAttempt = rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, requestId)
  await enteredFlush
  assert.equal(rt.state.views['writer-now'], undefined)
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now']?.id, pending.id,
    'concurrent rt.save() while flushReplySession is pending must preserve view on disk')

  finishFlush(true)
  assert.equal(await succeedingAttempt, true)
  assert.equal(await rt.confirmImCardClaim(requestId, { sessionId: 'writer-now' }), undefined)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now'], undefined,
    'successful answerView must clear claim before rt.save() so state.json drops the view')
})

test('non-deterministic IM requestId restores view on flush failure, and concurrent close skips duplicate settleViewWait', async (t) => {
  const { home, ctx, show, team, stop } = await start()
  t.after(stop)
  await show('writer-now', { title: 'Pick', view: CHOICES }, 'call-view-random')
  const pending = (await team()).views['writer-now']
  const randomRequestId = 'im:telegram:550e8400-e29b-41d4-a716-446655440000'

  const originalFlush = ctx.sessions.flush
  ctx.sessions.flush = async () => false
  await assert.rejects(
    () => rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, randomRequestId),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.views['writer-now']?.id, pending.id, 'non-deterministic IM view request must restore state.views')
  assert.equal(await rt.confirmImCardClaim(randomRequestId, { sessionId: 'writer-now' }), undefined,
    'non-deterministic IM view request must not register in pendingImCardClaims')

  // Concurrent offCardClosed settlement while flushReplySession is parked sets imClaim.settled === true,
  // so answerView skips calling settleViewWait a second time.
  const deterministicRequestId = `im:telegram:c1:action:bot1:act-v-conc-${pending.id}`
  let lookupCalls = 0
  const resolvedWaits = []
  const viewWait = { waitId: 'wt-v-conc', workId: 'fg-writer-now', kind: 'user_question', status: 'open', targetId: `view:${pending.id}`, required: true }
  const previousExistingCoordDb = rt.existingCoordDb
  rt.existingCoordDb = () => ({
    readonly: false,
    isClosed: () => false,
    findUserQuestionWaitsByCard: ({ cardId }) => {
      lookupCalls += 1
      return cardId === pending.id && viewWait.status === 'open' ? [viewWait] : []
    },
    getWork: id => (id === viewWait.workId ? { workId: id, kind: 'foreground', status: 'waiting' } : undefined),
    getForegroundWork: () => undefined,
    getWorkBySessionId: () => undefined,
    listWorks: () => [],
    peekReady: () => undefined,
    transaction: fn => fn(),
    resolveWait: ({ waitId, status, resolution }) => {
      resolvedWaits.push({ waitId, status, resolution })
      viewWait.status = status
    },
    listWaits: () => [],
    listInbox: () => [],
  })
  t.after(() => {
    rt.existingCoordDb = previousExistingCoordDb
    ctx.sessions.flush = originalFlush
  })

  let releaseFlush
  const flushEntered = new Promise(resolve => { releaseFlush = resolve })
  let finishFlush
  const flushGate = new Promise(resolve => { finishFlush = resolve })
  ctx.sessions.flush = async () => {
    releaseFlush()
    return flushGate
  }

  const pendingAnswer = rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, deterministicRequestId)
  await flushEntered
  const lookupsBeforeClose = lookupCalls
  rt.closeCard('writer-now', pending, 'replied')
  assert.equal(viewWait.status, 'resolved')
  assert.equal(resolvedWaits.length, 1)
  const lookupsAfterClose = lookupCalls
  assert.equal(lookupsAfterClose, lookupsBeforeClose + 1)

  finishFlush(true)
  assert.equal(await pendingAnswer, true)
  assert.equal(lookupCalls, lookupsAfterClose,
    'alreadySettled === true must skip calling settleViewWait / resolveUserQuestionWait a second time')
  assert.equal(resolvedWaits.length, 1)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now'], undefined)
})

test('same-run non-IM answerView calls use distinct per-card idempotencyKeys while keeping source.rpcId', async (t) => {
  const { show, team, sent, stop } = await start()
  t.after(stop)
  const runRpcId = 'api:key-1:run-42:v'

  await show('writer-now', { title: 'Pick 1', view: CHOICES }, 'call-v-run-1')
  const v1 = (await team()).views['writer-now']
  assert.equal(await rt.answerView('writer-now', v1.id, 'pick', { selected: ['A'] }, runRpcId), true)

  await show('writer-now', { title: 'Pick 2', view: CHOICES }, 'call-v-run-2')
  const v2 = (await team()).views['writer-now']
  assert.ok(v2 && v2.id !== v1.id)
  assert.equal(await rt.answerView('writer-now', v2.id, 'pick', { selected: ['B'] }, runRpcId), true)

  assert.equal(sent.length, 2)
  assert.deepEqual(sent.map(entry => entry.options?.idempotencyKey), [
    `card:view:writer-now:${v1.id}`,
    `card:view:writer-now:${v2.id}`,
  ], 'non-IM view answers must use per-card idempotencyKey instead of colliding on run-level requestId')
  assert.deepEqual(sent.map(entry => entry.message?.source?.rpcId), [runRpcId, runRpcId])
})

test('answerView rejects coordDirectContinuation flush === false across retries and settles once flush recovers', async (t) => {
  const { ctx, show, team, sent, stop } = await start()
  t.after(stop)
  const originalFlush = ctx.sessions.flush
  t.after(() => { ctx.sessions.flush = originalFlush })

  await show('writer-now', { title: 'Direct view', view: CHOICES }, 'call-v-direct')
  const directPending = (await team()).views['writer-now']
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer-now', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `view:${directPending.id}`, required: true })

  ctx.sessions.flush = async () => false
  await assert.rejects(
    () => rt.answerView('writer-now', directPending.id, 'pick', { selected: ['A'] }),
    error => error?.code === 'session/flush-failed' && error?.delivered === true && error?.durable === false,
  )
  assert.equal(rt.state.views['writer-now']?.id, directPending.id, 'Web/API direct continuation view must restore on flush === false')
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)
  assert.equal(sent.length, 1)
  const expectedViewKey = `coord-direct:${work.workId}:view:${directPending.id}`
  assert.equal(sent[0].options?.idempotencyKey, expectedViewKey,
    'answerView direct continuation must pass deterministic coord-direct idempotencyKey to agent.followup')
  assert.equal(sent[0].message?.source?.idempotencyKey, expectedViewKey)
  assert.deepEqual(
    (rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []).map(item => item.idempotencyKey),
    [expectedViewKey],
    'answerView direct continuation must persist deterministic coord-direct key in pendingDirectContinuations',
  )

  // Retry while flush is still false must keep rejecting without duplicating followup.
  await assert.rejects(
    () => rt.answerView('writer-now', directPending.id, 'pick', { selected: ['A'] }),
    error => error?.code === 'session/flush-failed' && error?.durable === false,
  )
  assert.equal(rt.state.views['writer-now']?.id, directPending.id)
  assert.equal(sent.length, 1)

  // stopped: true and unavailable: true must reject without deleting the open view or resolving wait.
  const origSendDirect = rt.sendDirectContinuation
  rt.sendDirectContinuation = async () => ({ sent: false, held: false, stopped: true })
  await assert.rejects(
    () => rt.answerView('writer-now', directPending.id, 'pick', { selected: ['A'] }),
    error => error?.code === 'ELOCKLOST',
  )
  assert.equal(rt.state.views['writer-now']?.id, directPending.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)
  rt.sendDirectContinuation = async () => ({ sent: false, held: false, unavailable: true })
  await assert.rejects(
    () => rt.answerView('writer-now', directPending.id, 'pick', { selected: ['A'] }),
    error => error?.code === 'bot/unavailable',
  )
  assert.equal(rt.state.views['writer-now']?.id, directPending.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)
  rt.sendDirectContinuation = origSendDirect

  ctx.sessions.flush = async () => true
  assert.equal(await rt.answerView('writer-now', directPending.id, 'pick', { selected: ['A'] }), true)
  assert.equal(rt.state.views['writer-now'], undefined)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 0)
  assert.equal(sent.length, 1)
})

test('answerView normalizes thrown sessions.flush() errors to session/flush-failed and keeps deterministic IM claim deferred', async (t) => {
  const { home, ctx, show, team, stop } = await start()
  t.after(stop)
  const originalFlush = ctx.sessions.flush
  t.after(() => { ctx.sessions.flush = originalFlush })

  await show('writer-now', { title: 'Throw view', view: CHOICES }, 'call-v-throw')
  const throwPending = (await team()).views['writer-now']
  const imReqId = `im:telegram:c1:action:bot1:act-v-throw-${throwPending.id}`
  ctx.sessions.flush = async () => { throw new Error('view flush eio') }
  await assert.rejects(
    () => rt.answerView('writer-now', throwPending.id, 'pick', { selected: ['A'] }, imReqId),
    error => error?.code === 'session/flush-failed'
      && error?.delivered === true
      && error?.durable === false
      && error?.sessionId === 'writer-now'
      && error?.cause?.message === 'view flush eio',
  )
  assert.equal(rt.state.views['writer-now'], undefined, 'deterministic IM view claim stays removed in memory on thrown flush')
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'view', throwPending.id), true)
  await rt.save()
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now']?.id, throwPending.id)

  ctx.sessions.flush = async () => true
  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer-now', alreadyDurable: true }), true)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now'], undefined)
})

test('R6 P2-1: answerView retains flushed imClaim when rt.save() transiently throws so redelivery persists deletion', async (t) => {
  const { home, ctx, show, team, stop } = await start()
  t.after(stop)
  const originalFlush = ctx.sessions.flush
  ctx.sessions.flush = async () => true
  t.after(() => { ctx.sessions.flush = originalFlush })

  await show('writer-now', { title: 'Save fail view', view: CHOICES }, 'call-r6-v-save')
  const pending = (await team()).views['writer-now']
  const imReqId = `im:telegram:c1:action:bot1:act-r6-v-save-${pending.id}`

  const origSave = rt.save
  let failSaveOnce = true
  rt.save = async (...args) => {
    if (failSaveOnce) {
      failSaveOnce = false
      throw new Error('transient view save boom')
    }
    return origSave.apply(rt, args)
  }
  await assert.rejects(
    () => rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, imReqId),
    /transient view save boom/,
  )
  rt.save = origSave

  assert.equal(rt.state.views['writer-now'], undefined)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'view', pending.id), true,
    'imClaim must remain in pendingImCardClaims when rt.save() fails after flush')
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now']?.id, pending.id)

  assert.equal(await rt.confirmImCardClaim(imReqId, { sessionId: 'writer-now', throwOnSaveError: true, alreadyDurable: true }), true)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'view', pending.id), false)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now'], undefined)
})

test('R10 P1: answerView + sendDirectContinuation preserves deterministic coord-direct key across pending retry', async (t) => {
  const { show, team, sent, stop } = await start()
  t.after(stop)

  await show('writer-now', { title: 'Pending view retry', view: CHOICES }, 'call-r10-v-det')
  const pending = (await team()).views['writer-now']
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer-now', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `view:${pending.id}`, required: true })
  rt.coordDb.pauseWork(work.workId, { reason: 'pause-before-view-enqueue' })

  const expectedKey = `coord-direct:${work.workId}:view:${pending.id}`
  assert.equal(await rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }), true)
  const pending1 = rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
  assert.equal(pending1.length, 1)
  assert.equal(pending1[0].state, 'pending')
  assert.equal(pending1[0].idempotencyKey, expectedKey)
  assert.equal(sent.length, 0)

  rt.coordDb.resumeWork(work.workId, { resumeChain: false })
  const res = await rt.sendDirectContinuation({
    sessionId: 'writer-now',
    workId: work.workId,
    coordWaitTarget: `view:${pending.id}`,
    content: text('A'),
    source: {
      kind: 'ds-bot:reply',
      coordDirectContinuation: true,
      coordWorkId: work.workId,
      coordWaitTarget: `view:${pending.id}`,
      idempotencyKey: expectedKey,
    },
  })
  assert.equal(res.sent, true)
  const pending2 = rt.coordDb.getWork(work.workId).meta?.pendingDirectContinuations ?? []
  assert.equal(pending2.length, 1, 'view pending retry via source.idempotencyKey must not duplicate pendingDirectContinuations')
  assert.equal(pending2[0].idempotencyKey, expectedKey)
  assert.equal(pending2[0].state, 'enqueued')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].options?.idempotencyKey, expectedKey)
  assert.equal(sent[0].message?.source?.idempotencyKey, expectedKey)
})

test('R13 P1-1: answerView rejects terminal/missing sendDirectContinuation and defers held deterministic IM view', async (t) => {
  const { home, show, team, stop } = await start()
  t.after(stop)
  await show('writer-now', { title: 'R13 view tmh', view: CHOICES }, 'call-r13-v-tmh')
  const pending = (await team()).views['writer-now']
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer-now', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `view:${pending.id}`, required: true })

  const origSendDirect = rt.sendDirectContinuation
  t.after(() => { rt.sendDirectContinuation = origSendDirect })

  rt.sendDirectContinuation = async () => ({ sent: false, held: false, terminal: true, discarded: false })
  await assert.rejects(
    () => rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }),
    error => error?.code === 'bot/stale' && error?.terminal === true,
  )
  assert.equal(rt.state.views['writer-now']?.id, pending.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  rt.sendDirectContinuation = async () => ({ sent: false, held: false, missing: true })
  await assert.rejects(
    () => rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }),
    error => error?.code === 'bot/unavailable' && error?.missing === true,
  )
  assert.equal(rt.state.views['writer-now']?.id, pending.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)

  const imReqId = `im:telegram:c1:action:bot1:act-r13-vheld-${pending.id}`
  rt.sendDirectContinuation = async () => ({ sent: false, held: true, status: 'paused' })
  await assert.rejects(
    () => rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false && error?.held === true,
  )
  assert.equal(rt.state.views['writer-now'], undefined)
  assert.equal(rt.matchesPendingImCardClaim(imReqId, 'view', pending.id), true)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now']?.id, pending.id)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 1)
})

test('R14 P1-3: answerView preserves held: true and rebound sessionId when sendDirectContinuation returns durable: false + held: true', async (t) => {
  const { home, show, team, stop } = await start()
  t.after(stop)
  await show('writer-now', { title: 'R14 view rebound held', view: CHOICES }, 'call-r14-v-rebound')
  const pending = (await team()).views['writer-now']
  const { work } = rt.coordDb.createWork({ botId: 'writer', kind: 'task', sessionId: 'writer-now', priority: 'interactive' })
  rt.coordDb.parkWaiting(work.workId)
  rt.coordDb.addWait({ workId: work.workId, kind: 'user_question', targetId: `view:${pending.id}`, required: true })

  const origSendDirect = rt.sendDirectContinuation
  const origHasPending = rt.hasPendingDirectContinuation
  const origReadEvidence = rt.readSessionEvidence
  const readSids = []
  let stillHeld = true
  rt.hasPendingDirectContinuation = () => stillHeld
  rt.readSessionEvidence = async (sid) => {
    readSids.push(sid)
    return {
      status: 'ok',
      persisted: true,
      events: [{ type: 'user/message', data: { content: text('A'), source: { kind: 'ds-bot:reply', rpcId: imReqId } } }],
    }
  }
  t.after(() => {
    rt.sendDirectContinuation = origSendDirect
    rt.hasPendingDirectContinuation = origHasPending
    rt.readSessionEvidence = origReadEvidence
  })

  const imReqId = `im:telegram:c1:action:bot1:act-r14-vrebound-${pending.id}`
  rt.sendDirectContinuation = async () => ({
    sent: false,
    held: true,
    durable: false,
    sessionId: 'writer-rebound',
    error: Object.assign(new Error('flush failed on rebound session'), { code: 'session/flush-failed', delivered: true, durable: false, sessionId: 'writer-rebound' }),
  })
  await assert.rejects(
    () => rt.answerView('writer-now', pending.id, 'pick', { selected: ['A'] }, imReqId),
    error => error?.code === 'session/flush-failed' && error?.durable === false && error?.held === true && error?.sessionId === 'writer-rebound',
  )
  assert.equal(rt.state.views['writer-now'], undefined)
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now']?.id, pending.id)

  // While continuation is still held, reconcileAbsentImCardClaim keeps claim unconfirmed (does not restore view).
  assert.deepEqual(await rt.reconcileAbsentImCardClaim(imReqId), { status: 'unconfirmed' })
  assert.equal(rt.state.views['writer-now'], undefined)

  // Confirming the claim without an explicit sessionId targets the rebound sessionId (`writer-rebound`).
  stillHeld = false
  assert.equal(await rt.confirmImCardClaim(imReqId), true)
  assert.deepEqual(readSids, ['writer-rebound'])
  assert.equal(JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).views['writer-now'], undefined)
  assert.equal(rt.coordDb.listWaits({ workId: work.workId, status: 'open' }).length, 0)
})
