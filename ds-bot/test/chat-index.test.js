import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { install, termQuery } from '../src/host/chat-index.js'

function runtime(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-'))
  const events = Array.from({ length: 12 }, (_, seq) => ({ seq, time: seq, text: `message 会议 ${seq}` }))
  const dispose = []
  const rt = {
    home,
    ctx: {
      effect: fn => dispose.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
    clock: time => String(time),
    warn: (...args) => assert.fail(args.join(' ')),
  }
  t.after(() => { for (const close of dispose) close(); rmSync(home, { recursive: true, force: true }) })
  install(rt)
  return { rt, events, path: join(home, 'chat-index.sqlite') }
}

test('v3 marks and content are rebuilt from logs on the first read', async t => {
  const { rt, path } = runtime(t)
  const old = new DatabaseSync(path)
  old.exec(`
    CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, tokenize = 'trigram');
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
    INSERT INTO lines VALUES ('stale', 's1', 0, 0, 'user');
    INSERT INTO marks VALUES ('s1', 11, 1, 1, -1);
    PRAGMA user_version = 3;
  `)
  old.close()
  const latest = await rt.latestOwnChat('b', { limit: 12 })
  assert.equal(latest.length, 12)
  assert.equal(latest[0], '[#0 · 0] User: message 会议 0')
  const db = new DatabaseSync(path)
  try { assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8) } finally { db.close() }
})

test('v4 index rebuilds to v8 so previously indexed scheduled reminders become searchable', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-v4-'))
  const events = [
    { seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: 'reminder_prompt_json: "Check nightly build status"' }] } },
    { seq: 1, time: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Nightly build is green.' }] } } },
  ]
  const dispose = []
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => dispose.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: (...args) => assert.fail(args.join(' ')),
  }
  t.after(() => { for (const close of dispose) close(); rmSync(home, { recursive: true, force: true }) })
  install(rt)
  const path = join(home, 'chat-index.sqlite')
  const old = new DatabaseSync(path)
  old.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, session TEXT NOT NULL, seq INTEGER NOT NULL, time INTEGER NOT NULL, who TEXT NOT NULL, text TEXT NOT NULL, UNIQUE (session, seq));
    CREATE VIRTUAL TABLE lines USING fts5(text, content='messages', content_rowid='id', tokenize = 'trigram');
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
    INSERT INTO marks VALUES ('s1', 1, 0, 1, -1);
    PRAGMA user_version = 4;
  `)
  old.close()
  const found = await rt.searchOwnChat('b', 'Check nightly build status', { limit: 10 })
  assert.equal(found.lines.length, 1)
  assert.match(found.lines[0], /Check nightly build status/)
  const db = new DatabaseSync(path)
  try { assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8) } finally { db.close() }
})

test('FTS and indexed history agree, including subsequent catch-up and empty reads', async t => {
  const { rt, events, path } = runtime(t)
  const latest = await rt.latestOwnChat('b', { limit: 12 })
  assert.deepEqual((await rt.aroundOwnChat('b', '#6')).lines, latest)
  for (const query of ['message', '会议', 'message 会议']) {
    assert.deepEqual((await rt.searchOwnChat('b', query, { limit: 12 })).lines, latest)
  }
  assert.deepEqual((await rt.searchOwnChat('b', 'absent')).lines, [])
  assert.deepEqual((await rt.aroundOwnChat('b', '#99')).lines, latest.slice(-6))
  assert.match((await rt.aroundOwnChat('b', 'invalid')).error, /not an anchor/)
  const db = new DatabaseSync(path)
  try {
    db.exec("INSERT INTO lines (lines, rank) VALUES ('integrity-check', 1)")
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 12)
    for (const query of ['message', '会议']) {
      const { sql, args } = termQuery([query], ['s1'], 20)
      assert.equal(db.prepare(sql).all(...args).length, 12)
    }
    const source = readFileSync(new URL('../src/host/chat-index.js', import.meta.url), 'utf8')
    for (const [name, params] of [['before', ['s1', 6, 6]], ['from', ['s1', 6, 6]], ['between', ['s1', 3, 6, 6]]]) {
      const sql = new RegExp(`${name}: db.prepare\\('([^']+)'\\)`).exec(source)?.[1]
      assert.ok(sql)
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail).join('\n')
      assert.match(plan, /USING INDEX messages_session_seq/)
      assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/)
    }
    events.push({ seq: 12, time: 12, text: 'message 会议 12' })
    const appended = await rt.latestOwnChat('b', { limit: 13 })
    assert.deepEqual(appended, [...latest, '[#12 · 12] User: message 会议 12'])
    assert.deepEqual((await rt.searchOwnChat('b', 'message', { limit: 13 })).lines, appended)
    db.exec("INSERT INTO lines (lines, rank) VALUES ('integrity-check', 1)")
    assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 13)
  } finally { db.close() }
  rt.partsOf = () => []
  assert.deepEqual(await rt.latestOwnChat('b'), [])
  assert.deepEqual((await rt.searchOwnChat('b', 'message')).lines, [])
})

test('chat index does not open or leak chat-index.sqlite while or after disposing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const disposers = []
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: [], hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    partLines: async function* () {},
    resolveAgent: async () => ({ session: { seq: 0 } }),
    historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
    clock: time => String(time),
    warn: (...args) => assert.fail(args.join(' ')),
  }
  install(rt)
  const indexPath = join(home, 'chat-index.sqlite')
  // Trigger openIndex() in flight and dispose immediately before it settles.
  const inflight = rt.latestOwnChat('b', { limit: 5 })
  await Promise.all(disposers.map(fn => fn()))
  rmSync(home, { recursive: true, force: true })
  await inflight
  // Late post-dispose reads (e.g. an in-flight groupSessionFor calling ownChatBrief)
  // must fall back cleanly without recreating home or leaking a new SQLite handle.
  await rt.ownChatBrief({ id: 'b', name: 'Bot' })
  assert.equal(existsSync(indexPath), false)
  assert.equal(existsSync(home), false)
})

test('disposing during in-flight multi-part catchUp never touches the closed database or warns', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-catchup-dispose-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const disposers = []
  let releasePage
  let pageCalls = 0
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: {
        page: async () => {
          pageCalls += 1
          if (pageCalls === 1) await new Promise(resolve => { releasePage = resolve })
          return { records: [{ event: { seq: 0, time: 1, text: 'hello' } }], hasMore: false }
        },
      },
    },
    partsOf: () => [
      { sessionId: 's1', number: 1, startedAt: 0 },
      { sessionId: 's2', number: 2, startedAt: 1 },
    ],
    partLines: async function* () {},
    resolveAgent: async () => ({ session: { seq: 1 } }),
    historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
    clock: time => String(time),
    warn: (...args) => assert.fail(`unexpected warn during dispose: ${args.join(' ')}`),
  }
  install(rt)
  const pending = rt.latestOwnChat('b', { limit: 5 })
  // Wait until openIndex() succeeded and part 1 is blocked inside sessionController.page().
  while (releasePage === undefined) await new Promise(resolve => setTimeout(resolve, 5))
  await Promise.all(disposers.map(fn => fn()))
  releasePage()
  await pending
  // Second part must never have been indexed against the closed DB.
  assert.equal(pageCalls, 1)
})

async function runtimeWithEvents(t, events) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-im-'))
  const dispose = []
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => dispose.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: (...args) => assert.fail(args.join(' ')),
  }
  const disposeAll = () => Promise.all(dispose.splice(0).map(close => close()))
  t.after(async () => { await disposeAll(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  install(rt)
  return { rt, home, path: join(home, 'chat-index.sqlite'), dispose: disposeAll }
}

const imEvent = (seq, platform, text) => ({
  seq,
  time: seq + 1,
  type: 'user/message',
  data: {
    source: { kind: 'user', rpcId: `im:${platform}:opaque-transport-id` },
    content: [{ type: 'text', text }],
  },
})

test('IM messages carry a sanitized platform label into indexed browse and search', async (t) => {
  const events = [
    imEvent(0, 'telegram', 'hello from phone'),
    { seq: 1, time: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello from desktop' }] } },
  ]
  const { rt } = await runtimeWithEvents(t, events)
  const browse = await rt.browseOwnChat('b', { limit: 10 })
  assert.ok(browse.lines.some(line => line.includes('User (via Telegram): hello from phone')), browse.lines.join('\n'))
  assert.ok(browse.lines.some(line => line.includes('User: hello from desktop')), browse.lines.join('\n'))
  const found = await rt.searchOwnChat('b', 'hello', { limit: 10 })
  assert.ok(found.lines.some(line => line.includes('User (via Telegram): hello from phone')), found.lines.join('\n'))
  const channel = await rt.searchOwnChat('b', 'Telegram', { limit: 10 })
  assert.equal(channel.lines.length, 1)
  assert.match(channel.lines[0], /User \(via Telegram\): hello from phone/)
  assert.doesNotMatch(channel.lines[0], /opaque-transport-id/)

  const qqEvents = [imEvent(0, 'qq', 'hello from qq')]
  const qq = await runtimeWithEvents(t, qqEvents)
  const qqChannel = await qq.rt.searchOwnChat('b', 'QQ', { limit: 10 })
  assert.equal(qqChannel.lines.length, 1)
  assert.match(qqChannel.lines[0], /User \(via QQ\): hello from qq/)
})

test('a v7 index upgrades without dropping rows and labels historical IM messages from source rpcIds', async (t) => {
  const events = [imEvent(0, 'telegram', 'hello from phone')]
  const { rt, path } = await runtimeWithEvents(t, events)
  const old = new DatabaseSync(path)
  old.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, text, session, seq, time, who);
    CREATE INDEX messages_session_seq ON messages (session, seq);
    CREATE INDEX messages_session_time ON messages (session, time DESC);
    CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_calls (session TEXT NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', PRIMARY KEY (session, call_id));
    CREATE TABLE tool_outputs (id INTEGER PRIMARY KEY, session TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL, time INTEGER NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, UNIQUE (session, seq));
    CREATE INDEX tool_outputs_call_lookup ON tool_outputs (call_id, session, seq DESC);
    CREATE INDEX tool_outputs_session_seq ON tool_outputs (session, seq);
    CREATE INDEX tool_outputs_session_ok ON tool_outputs (session, ok, seq DESC);
    CREATE VIRTUAL TABLE tool_lines USING fts5(name, args, files, text, session UNINDEXED, seq UNINDEXED, call_id UNINDEXED, time UNINDEXED, ok UNINDEXED, content = 'tool_outputs', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, sealed INTEGER NOT NULL);
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
    INSERT INTO messages (text, session, seq, time, who) VALUES ('hello from phone', 's1', 0, 1, 'user');
    INSERT INTO lines (rowid, text, session, seq, time, who) VALUES (1, 'hello from phone', 's1', 0, 1, 'user');
    INSERT INTO marks VALUES ('s1', 0, 1, 1, -1);
    PRAGMA user_version = 7;
  `)
  old.close()
  const [latest, concurrent] = await Promise.all([
    rt.latestOwnChat('b', { limit: 10 }),
    rt.latestOwnChat('b', { limit: 10 }),
  ])
  assert.ok(latest.some(line => line.includes('User (via Telegram): hello from phone')), latest.join('\n'))
  assert.ok(concurrent.some(line => line.includes('User (via Telegram): hello from phone')), concurrent.join('\n'))
  const channel = await rt.searchOwnChat('b', 'Telegram', { limit: 10 })
  assert.equal(channel.lines.length, 1, channel.lines.join('\n'))
  const db = new DatabaseSync(path)
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8)
    assert.equal(db.prepare('SELECT text FROM messages WHERE session = ? AND seq = ?').get('s1', 0)?.text, 'hello from phone')
  } finally { db.close() }
})

test('a v7 index finds historical IM messages directly via searchOwnChat without a prior browse/latest read and passes FTS5 integrity', async (t) => {
  const events = [
    imEvent(0, 'telegram', 'older telegram deploy'),
    { seq: 1, time: 2, type: 'user/message', data: { source: { kind: 'user-question-reply', rpcId: 'im:feishu:opaque-card-reply' }, content: [{ type: 'text', text: 'approved on feishu' }] } },
  ]
  const { rt, path } = await runtimeWithEvents(t, events)
  const old = new DatabaseSync(path)
  old.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, text, session, seq, time, who);
    CREATE INDEX messages_session_seq ON messages (session, seq);
    CREATE INDEX messages_session_time ON messages (session, time DESC);
    CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_calls (session TEXT NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', PRIMARY KEY (session, call_id));
    CREATE TABLE tool_outputs (id INTEGER PRIMARY KEY, session TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL, time INTEGER NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, UNIQUE (session, seq));
    CREATE INDEX tool_outputs_call_lookup ON tool_outputs (call_id, session, seq DESC);
    CREATE INDEX tool_outputs_session_seq ON tool_outputs (session, seq);
    CREATE INDEX tool_outputs_session_ok ON tool_outputs (session, ok, seq DESC);
    CREATE VIRTUAL TABLE tool_lines USING fts5(name, args, files, text, session UNINDEXED, seq UNINDEXED, call_id UNINDEXED, time UNINDEXED, ok UNINDEXED, content = 'tool_outputs', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, sealed INTEGER NOT NULL);
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
    INSERT INTO messages (text, session, seq, time, who) VALUES ('older telegram deploy', 's1', 0, 1, 'user');
    INSERT INTO lines (rowid, text, session, seq, time, who) VALUES (1, 'older telegram deploy', 's1', 0, 1, 'user');
    INSERT INTO messages (text, session, seq, time, who) VALUES ('approved on feishu', 's1', 1, 2, 'user');
    INSERT INTO lines (rowid, text, session, seq, time, who) VALUES (2, 'approved on feishu', 's1', 1, 2, 'user');
    INSERT INTO marks VALUES ('s1', 1, 1, 1, -1);
    PRAGMA user_version = 7;
  `)
  old.close()

  // Direct channel search right after v7 -> v8 upgrade (no latestOwnChat/browseOwnChat beforehand).
  const direct = await rt.searchOwnChat('b', 'Telegram', { limit: 10 })
  assert.equal(direct.lines.length, 1, direct.lines.join('\n'))
  assert.match(direct.lines[0], /User \(via Telegram\): older telegram deploy/)

  const cardReply = await rt.searchOwnChat('b', 'Feishu', { limit: 10 })
  assert.equal(cardReply.lines.length, 1, cardReply.lines.join('\n'))
  assert.match(cardReply.lines[0], /User \(via Feishu \/ Lark\): approved on feishu/)

  const db = new DatabaseSync(path)
  try {
    db.exec("INSERT INTO lines(lines) VALUES('integrity-check')")
  } finally { db.close() }
})

test('browseOwnChat does not touch a closed SQLite handle if disposed during backfillImVia', async (t) => {
  const events = [imEvent(0, 'telegram', 'dispose race test')]
  let releasePage
  let pageEntered
  const pageEnteredPromise = new Promise(resolve => { pageEntered = resolve })
  const pageGate = new Promise(resolve => { releasePage = resolve })
  const { rt, path, dispose } = await runtimeWithEvents(t, events)
  const old = new DatabaseSync(path)
  old.exec(`
    CREATE TABLE messages (id INTEGER PRIMARY KEY, text, session, seq, time, who);
    CREATE INDEX messages_session_seq ON messages (session, seq);
    CREATE INDEX messages_session_time ON messages (session, time DESC);
    CREATE VIRTUAL TABLE lines USING fts5(text, session UNINDEXED, seq UNINDEXED, time UNINDEXED, who UNINDEXED, content = 'messages', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_calls (session TEXT NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', PRIMARY KEY (session, call_id));
    CREATE TABLE tool_outputs (id INTEGER PRIMARY KEY, session TEXT NOT NULL, seq INTEGER NOT NULL, call_id TEXT NOT NULL, time INTEGER NOT NULL, name TEXT NOT NULL, ok INTEGER NOT NULL, args TEXT NOT NULL DEFAULT '', files TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, UNIQUE (session, seq));
    CREATE INDEX tool_outputs_call_lookup ON tool_outputs (call_id, session, seq DESC);
    CREATE INDEX tool_outputs_session_seq ON tool_outputs (session, seq);
    CREATE INDEX tool_outputs_session_ok ON tool_outputs (session, ok, seq DESC);
    CREATE VIRTUAL TABLE tool_lines USING fts5(name, args, files, text, session UNINDEXED, seq UNINDEXED, call_id UNINDEXED, time UNINDEXED, ok UNINDEXED, content = 'tool_outputs', content_rowid = 'id', tokenize = 'trigram');
    CREATE TABLE tool_marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, sealed INTEGER NOT NULL);
    CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, keep INTEGER NOT NULL, sealed INTEGER NOT NULL, turn INTEGER NOT NULL);
    INSERT INTO messages (text, session, seq, time, who) VALUES ('dispose race test', 's1', 0, 1, 'user');
    INSERT INTO lines (rowid, text, session, seq, time, who) VALUES (1, 'dispose race test', 's1', 0, 1, 'user');
    INSERT INTO marks VALUES ('s1', 0, 1, 1, -1);
    PRAGMA user_version = 7;
  `)
  old.close()

  const origPage = rt.ctx.sessionController.page
  rt.ctx.sessionController.page = async (...args) => {
    pageEntered()
    await pageGate
    return origPage(...args)
  }
  const browsePromise = rt.browseOwnChat('b', { limit: 10 })
  await pageEnteredPromise
  const disposePromise = dispose()
  releasePage()
  const [res] = await Promise.all([browsePromise, disposePromise])
  assert.ok(Array.isArray(res.lines))
})

test('a forgetChatIndexSession during an in-flight message catchUp keeps the messages', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-forget-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const disposers = []
  let releasePage
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: {
        page: async () => {
          await new Promise(resolve => { releasePage = resolve })
          return { records: [{ event: { seq: 0, time: 1, text: 'CANARY_FORGET_4715 message' } }], hasMore: false }
        },
      },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    partLines: async function* () {},
    resolveAgent: async () => ({ session: { seq: 1 } }),
    historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
    clock: time => String(time),
    warn: (...args) => { throw new Error(`unexpected warn: ${args.join(' ')}`) },
  }
  install(rt)
  const pending = rt.searchOwnChat('b', 'CANARY_FORGET_4715')
  while (releasePage === undefined) await new Promise(resolve => setTimeout(resolve, 5))
  rt.forgetChatIndexSession('s1')
  releasePage()
  const found = await pending
  assert.ok(found.lines.length > 0, 'the messages read before the forget are still indexed')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    assert.ok(db.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('s1').n > 0)
  } finally { db.close() }
})

test('fallback scans skip purged sessions instead of returning cleared content', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-purge-'))
  const disposers = []
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: [{ event: { seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_PURGE_4715 message' }] } } }], hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    partLines: async function* () {
      yield { seq: 0, time: 1, text: 'CANARY_PURGE_4715 message', who: 'user' }
    },
    resolveAgent: async () => ({ session: { seq: 1 } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: (...args) => { throw new Error(`unexpected warn: ${args.join(' ')}`) },
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.searchOwnChat('b', 'CANARY_PURGE_4715')).lines.length > 0, 'the part is searchable before the clear')
  await rt.purgeChatIndexSessions(['s1'])
  await Promise.all(disposers.splice(0).map(close => close()))
  assert.deepEqual((await rt.searchOwnChat('b', 'CANARY_PURGE_4715')).lines, [], 'the log fallback no longer returns cleared content')
})


test('browseOwnChat returns an empty page for a session whose purge is still pending', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-browse-purge-'))
  const disposers = []
  const events = Array.from({ length: 6 }, (_, seq) => imEvent(seq, 'telegram', `CANARY_BROWSE_PURGE hello ${seq}`))
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  const disposeAll = () => Promise.all(disposers.splice(0).map(close => close()))
  t.after(async () => { await disposeAll(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  assert.ok((await rt.browseOwnChat('b', { limit: 10 })).lines.length > 0, 'indexed browse reads the session before the clear')
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  const failed = await rt.purgeChatIndexSessions(['s1'])
  lock.exec('ROLLBACK')
  lock.close()
  assert.deepEqual(failed, ['s1'], 'the purge could not delete rows yet')
  const browse = await rt.browseOwnChat('b', { limit: 10 })
  assert.deepEqual(browse.lines, [], 'indexed browse must not return content from a session awaiting purge')
  assert.equal(browse.hasEarlier, false)
  assert.equal(browse.hasLater, false)
  assert.equal(browse.firstSeq, undefined)
  assert.equal(browse.lastSeq, undefined)
})

test('a purge that cannot delete rows is persisted and retried on the next load', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-purge-retry-'))
  const disposers = []
  const { historyEntry } = await import('../src/host/parts.js')
  const makeRt = () => {
    const rt = {
      home,
      ctx: {
        effect: fn => disposers.push(fn()),
        sessionController: { page: async () => ({ records: [{ event: { seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_PURGE_RETRY_4715 message' }] } } }], hasMore: false }) },
      },
      partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
      resolveAgent: async () => ({ session: { seq: 1 } }),
      historyEntry: (event, group) => historyEntry(event, group),
      clock: time => String(time),
      warn: () => {},
      onStoreLoaded: fn => { rt.loadedHook = fn; return () => {} },
    }
    return rt
  }
  const rt = makeRt()
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.searchOwnChat('b', 'CANARY_PURGE_RETRY_4715')).lines.length > 0)
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  const failed = await rt.purgeChatIndexSessions(['s1'])
  assert.deepEqual(failed, ['s1'], 'the failed session is reported')
  lock.exec('ROLLBACK')
  lock.close()
  const pendingFile = join(home, 'chat-index-purge.json')
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, 'utf8')), ['s1'], 'the unfinished purge is persisted')
  assert.deepEqual((await rt.searchOwnChat('b', 'CANARY_PURGE_RETRY_4715')).lines, [], 'the cleared content stays hidden in this process')
  const raw = new DatabaseSync(join(home, 'chat-index.sqlite'))
  assert.ok(raw.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('s1').n > 0, 'the rows are still on disk until the retry')
  raw.close()

  await Promise.all(disposers.splice(0).map(close => close()))
  const rt2 = makeRt()
  install(rt2)
  assert.equal(typeof rt2.loadedHook, 'function', 'the store load hook is registered for pending purges')
  rt2.loadedHook({ readOnly: false })
  const deadline = Date.now() + 15_000
  let remaining = -1
  while (Date.now() < deadline) {
    const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
    try { remaining = db.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('s1').n } finally { db.close() }
    if (remaining === 0 && !existsSync(pendingFile)) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(remaining, 0, 'the load hook retry removes the leftover rows')
  assert.equal(existsSync(pendingFile), false, 'the pending list is cleared once the retry succeeds')
})

test('a failed FTS rebuild stays pending and is retried even after the rows are gone', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-rebuild-retry-'))
  const disposers = []
  const { historyEntry } = await import('../src/host/parts.js')
  const events = [{ seq: 0, time: 1, text: 'CANARY_REBUILD_RETRY_4715 message', type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_REBUILD_RETRY_4715 message' }] } }]
  const makeRt = () => ({
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  })
  const origExec = DatabaseSync.prototype.exec
  let failRebuild = true
  let rebuilds = 0
  DatabaseSync.prototype.exec = function (sql, ...rest) {
    if (typeof sql === 'string' && sql.includes("'rebuild'")) {
      if (failRebuild) throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' })
      rebuilds += 1
    }
    return origExec.call(this, sql, ...rest)
  }
  t.after(async () => {
    DatabaseSync.prototype.exec = origExec
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = makeRt()
  install(rt)
  assert.ok((await rt.searchOwnChat('b', 'CANARY_REBUILD_RETRY_4715')).lines.length > 0)
  const failed = await rt.purgeChatIndexSessions(['s1'])
  assert.deepEqual(failed, ['s1'], 'the batch is reported as unfinished when the rebuild fails')
  const pendingFile = join(home, 'chat-index-purge.json')
  const saved = JSON.parse(readFileSync(pendingFile, 'utf8'))
  assert.equal(saved.rebuild, true, 'the pending file records that a rebuild is still owed')
  assert.deepEqual(saved.ids, ['s1'])
  const raw = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
  try { assert.equal(raw.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('s1').n, 0, 'the rows were deleted before the rebuild failed') } finally { raw.close() }

  await Promise.all(disposers.splice(0).map(close => close()))
  failRebuild = false
  const rt2 = makeRt()
  install(rt2)
  assert.deepEqual(await rt2.purgeChatIndexSessions([]), [])
  assert.ok(rebuilds >= 2, 'the retry rebuilds both FTS tables even though the session has no rows')
  assert.equal(existsSync(pendingFile), false, 'the pending file is cleared after the retry')
})

test('a failed pending purge write removes its temp file', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-tmp-cleanup-'))
  const disposers = []
  const { historyEntry } = await import('../src/host/parts.js')
  const events = [{ seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_TMP_CLEANUP_4715 message' }] } }]
  const warnings = []
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: (...args) => warnings.push(args.join(' ')),
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.searchOwnChat('b', 'CANARY_TMP_CLEANUP_4715')).lines.length > 0)
  // A directory where the pending file belongs makes replaceFile fail after the temp
  // file is written.
  mkdirSync(join(home, 'chat-index-purge.json'))
  await rt.purgeChatIndexSessions(['s1'])
  assert.ok(warnings.some(line => line.includes('pending chat index purges not saved')), warnings.join('\n'))
  const temps = readdirSync(home).filter(name => name.includes('.tmp'))
  assert.deepEqual(temps, [], 'the failed write leaves no temp file behind')
})

test('search keeps live session hits when a pending-purged session fills the SQL limit', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-purge-limit-'))
  const disposers = []
  const { historyEntry } = await import('../src/host/parts.js')
  const s1Events = []
  const s2Events = []
  for (let i = 0; i < 20; i += 1) {
    s1Events.push({ seq: i * 2, time: 1000 + i * 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `CANARY_LIMIT_4715 old ${i}` }] } })
    s1Events.push({ seq: i * 2 + 1, time: 1001 + i * 2, type: 'tool/call', data: { callId: `old-call-${i}`, name: 'read_file', arguments: JSON.stringify({ path: 'src/old.js' }) } })
    s1Events.push({ seq: i * 2 + 2, time: 1002 + i * 2, type: 'tool/result', data: { message: { toolCallId: `old-call-${i}`, ok: true, content: [{ type: 'text', text: `CANARY_TOOL_LIMIT_4715 old ${i}` }] } } })
  }
  s2Events.push(
    { seq: 0, time: 50, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_LIMIT_4715 live hit' }] } },
    { seq: 1, time: 51, type: 'tool/call', data: { callId: 'live-call', name: 'read_file', arguments: JSON.stringify({ path: 'src/live.js' }) } },
    { seq: 2, time: 52, type: 'tool/result', data: { message: { toolCallId: 'live-call', ok: true, content: [{ type: 'text', text: 'CANARY_TOOL_LIMIT_4715 live hit' }] } } },
  )
  // Keep seqs contiguous for the page cursor.
  s1Events.forEach((event, index) => { event.seq = index })
  const bySession = { s1: s1Events, s2: s2Events }
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: {
        page: async ({ address, throughSeq, beforeSeq, maxMessages }) => {
          const all = (bySession[address.sessionId] ?? []).filter(event => (throughSeq === undefined || event.seq <= throughSeq) && (beforeSeq === undefined || event.seq < beforeSeq))
          const records = maxMessages === undefined ? all : all.slice(-maxMessages)
          return { records: records.map(event => ({ event })), hasMore: records.length < all.length }
        },
      },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }, { sessionId: 's2', number: 2, startedAt: 0 }],
    resolveAgent: async id => ({ session: { seq: (bySession[id] ?? []).length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.equal((await rt.searchOwnChat('b', 'CANARY_LIMIT_4715', { limit: 50 })).lines.length, 21, 'both sessions are indexed before the clear')
  assert.equal((await rt.searchToolsOwnChat('b', { query: 'CANARY_TOOL_LIMIT_4715', limit: 50 })).lines.length, 21)
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  assert.deepEqual(await rt.purgeChatIndexSessions(['s1']), ['s1'], 'the purge is pending while the database is locked')
  lock.exec('ROLLBACK')
  lock.close()
  const messages = await rt.searchOwnChat('b', 'CANARY_LIMIT_4715')
  assert.equal(messages.lines.length, 1, 'the live session hit is not crowded out by pending-purged rows')
  assert.match(messages.lines[0], /live hit/)
  const tools = await rt.searchToolsOwnChat('b', { query: 'CANARY_TOOL_LIMIT_4715' })
  assert.equal(tools.lines.length, 1, 'the live session tool hit is not crowded out by pending-purged rows')
  assert.match(tools.lines[0], /live hit/)
})

test('a deferred purge hides cleared sessions from tool search, latest, around and recall reads', async (t) => {
  const events = [
    { seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_PURGE_READ message' }] } },
    { seq: 1, time: 2, type: 'tool/call', data: { callId: 'call-purge', name: 'read_file', arguments: JSON.stringify({ path: 'src/a.js' }) } },
    { seq: 2, time: 3, type: 'tool/result', data: { message: { toolCallId: 'call-purge', ok: true, content: [{ type: 'text', text: 'CANARY_PURGE_TOOL output' }] } } },
    { seq: 3, time: 4, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'CANARY_PURGE_READ reply' }] } } },
  ]
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-purge-read-'))
  const disposers = []
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.latestOwnChat('b', { limit: 10 })).length > 0, 'the part is indexed before the clear')
  assert.ok((await rt.searchToolsOwnChat('b', { query: 'CANARY_PURGE_TOOL' })).lines.length > 0)
  assert.ok((await rt.aroundOwnChat('b', '#0')).lines.length > 0)
  assert.equal((await rt.recallToolOutput('b', 'call-purge')).found, true)
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  const failed = await rt.purgeChatIndexSessions(['s1'])
  assert.deepEqual(failed, ['s1'])
  lock.exec('ROLLBACK')
  lock.close()
  const raw = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    assert.ok(raw.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('s1').n > 0, 'the rows stay on disk until the retry')
    assert.ok(raw.prepare('SELECT count(*) AS n FROM tool_outputs WHERE session = ?').get('s1').n > 0)
  } finally { raw.close() }
  assert.deepEqual((await rt.searchToolsOwnChat('b', { query: 'CANARY_PURGE_TOOL' })).lines, [], 'cleared tool outputs stay hidden')
  assert.deepEqual(await rt.latestOwnChat('b', { limit: 10 }), [], 'cleared messages stay hidden')
  assert.deepEqual((await rt.aroundOwnChat('b', '#0')).lines, [], 'anchored reads stay hidden')
  assert.equal((await rt.recallToolOutput('b', 'call-purge')).found, false, 'tool output recall stays hidden')
})

test('concurrent pending purge writes keep every id and leave no temp files behind', async (t) => {
  const events = [{ seq: 0, time: 1, text: 'CANARY_PURGE_QUEUE message', type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_PURGE_QUEUE message' }] } }]
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-purge-queue-'))
  const disposers = []
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: event => ({ text: event.text, who: 'user', keepAnswers: true }),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.latestOwnChat('b', { limit: 10 })).length > 0)
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  const [first, second] = await Promise.all([rt.purgeChatIndexSessions(['s1']), rt.purgeChatIndexSessions(['s2'])])
  // s1 holds rows and is locked out; s2 has no rows at all, so its purge completes
  // without touching the locked database and needs no retry.
  assert.deepEqual(first.sort(), ['s1'], 'the locked id stays pending')
  assert.deepEqual(second.sort(), ['s1'], 'the locked id stays pending')
  lock.exec('ROLLBACK')
  lock.close()
  const pendingFile = join(home, 'chat-index-purge.json')
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, 'utf8')).sort(), ['s1'], 'the locked pending id survives concurrent writes')
  const temps = readdirSync(home).filter(name => name.includes('.tmp'))
  assert.deepEqual(temps, [], 'no temp file is left behind')
  await rt.purgeChatIndexSessions([])
})

test('a read-only host neither retries pending purges nor writes the pending file or index', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-purge-readonly-'))
  const disposers = []
  const events = Array.from({ length: 4 }, (_, seq) => imEvent(seq, 'telegram', `CANARY_PURGE_RO hello ${seq}`))
  const { historyEntry } = await import('../src/host/parts.js')
  const makeRt = (readOnly) => {
    const rt = {
      home,
      ctx: {
        effect: fn => disposers.push(fn()),
        sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
      },
      partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
      resolveAgent: async () => ({ session: { seq: events.length } }),
      historyEntry: (event, group) => historyEntry(event, group),
      clock: time => String(time),
      warn: () => {},
      readOnly: () => readOnly,
    }
    rt.onStoreLoaded = fn => { rt.loaded = fn; return () => {} }
    install(rt)
    return rt
  }
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt1 = makeRt(undefined)
  assert.ok((await rt1.searchOwnChat('b', 'CANARY_PURGE_RO')).lines.length > 0)
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  assert.deepEqual(await rt1.purgeChatIndexSessions(['s1']), ['s1'])
  lock.exec('ROLLBACK')
  lock.close()
  const pendingFile = join(home, 'chat-index-purge.json')
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, 'utf8')), ['s1'])
  await Promise.all(disposers.splice(0).map(close => close()))

  const rt2 = makeRt('the team is open in another dsh')
  rt2.loaded({ readOnly: true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, 'utf8')), ['s1'], 'a read-only load leaves the pending file untouched')
  rt2.loaded({ readOnly: false })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, 'utf8')), ['s1'], 'a still-read-only host does not retry the purge')
  const raw = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    assert.ok(raw.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get('s1').n > 0, 'a read-only host deletes no index rows')
  } finally { raw.close() }
  assert.deepEqual(await rt2.purgeChatIndexSessions([]), ['s1'], 'the read-only purge reports the pending id and writes nothing')
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, 'utf8')), ['s1'])
})

test('overviewOwnChat reports cleared parts as empty while their purge is still pending', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-overview-purge-'))
  const disposers = []
  const events = Array.from({ length: 4 }, (_, seq) => imEvent(seq, 'telegram', `CANARY_OVERVIEW_PURGE hello ${seq}`))
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const before = await rt.overviewOwnChat('b')
  assert.ok(before.parts[0].messages > 0, 'the part is counted before the clear')
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  assert.deepEqual(await rt.purgeChatIndexSessions(['s1']), ['s1'])
  lock.exec('ROLLBACK')
  lock.close()
  const after = await rt.overviewOwnChat('b')
  assert.deepEqual([after.parts[0].messages, after.parts[0].tools, after.parts[0].errors], [0, 0, 0], 'a part whose purge is pending reads as empty, not as its residual rows')
})

test('searchOwnChat does not backfill IM channels for a session whose purge is pending', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-backfill-purge-'))
  const disposers = []
  const events = Array.from({ length: 4 }, (_, seq) => imEvent(seq, 'telegram', `CANARY_BACKFILL_PURGE hello ${seq}`))
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.searchOwnChat('b', 'CANARY_BACKFILL_PURGE')).lines.length > 0, 'the telegram lines are indexed')
  const raw = new DatabaseSync(join(home, 'chat-index.sqlite'))
  raw.exec("UPDATE messages SET via = NULL WHERE session = 's1'")
  raw.close()
  const lock = new DatabaseSync(join(home, 'chat-index.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  assert.deepEqual(await rt.purgeChatIndexSessions(['s1']), ['s1'])
  lock.exec('ROLLBACK')
  lock.close()
  assert.deepEqual((await rt.searchOwnChat('b', 'CANARY_BACKFILL_PURGE')).lines, [], 'the pending purge keeps the session hidden')
  const after = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    assert.equal(after.prepare("SELECT count(*) AS n FROM messages WHERE session = 's1' AND via IS NOT NULL").get().n, 0, 'no via backfill touches a purged session')
  } finally { after.close() }
})

async function midPurgeRuntime(t, { events, partLines }) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-midpurge-'))
  const disposers = []
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: {
        page: async () => ({ records: events.map(event => ({ event })), hasMore: false }),
        resolveAgent: async () => ({ session: { seq: events.length } }),
      },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  if (partLines !== undefined) rt.partLines = partLines
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const purgeNow = async () => {
    const previous = rt.readOnly
    rt.readOnly = () => 'locked for the test'
    try { await rt.purgeChatIndexSessions(['s1']) } finally { rt.readOnly = previous }
  }
  return { rt, disposeIndex: async () => { await Promise.all(disposers.splice(0).map(close => close())) }, purgeNow }
}

test('fallback scans drop a session purged while they await', async (t) => {
  const baseEvents = [
    { seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_MID_PURGE hello' }] } },
    { seq: 1, time: 2, type: 'tool/call', data: { callId: 'call-mid', name: 'read_file', arguments: JSON.stringify({ path: 'src/a.js' }) } },
    { seq: 2, time: 3, type: 'tool/result', data: { message: { toolCallId: 'call-mid', ok: true, content: [{ type: 'text', text: 'CANARY_MID_TOOL_OUTPUT' }] } } },
  ]

  // scanOwnChat: purge after the first yielded line.
  {
    const env = await midPurgeRuntime(t, {
      events: baseEvents,
      partLines: async function* () {
        yield { seq: 0, time: 1, text: 'CANARY_MID_PURGE hello', who: 'user' }
        await env.purgeNow()
        yield { seq: 1, time: 2, text: 'CANARY_MID_PURGE late', who: 'user' }
      },
    })
    await env.disposeIndex()
    const found = await env.rt.searchOwnChat('b', 'CANARY_MID_PURGE')
    assert.deepEqual(found.lines, [], 'a session purged mid-scan returns no lines')
  }

  // scanBrowsePart: purge during the log scan.
  {
    const env = await midPurgeRuntime(t, {
      events: baseEvents,
      partLines: async function* () {
        yield { seq: 0, time: 1, text: 'CANARY_MID_PURGE hello', who: 'user' }
        await env.purgeNow()
        yield { seq: 1, time: 2, text: 'CANARY_MID_PURGE late', who: 'user' }
      },
    })
    await env.disposeIndex()
    const page = await env.rt.browseOwnChat('b', { limit: 5 })
    assert.deepEqual(page.lines, [], 'a session purged mid-browse returns an empty page')
  }

  // scanToolCalls: purge during the page read.
  {
    let env
    env = await midPurgeRuntime(t, {
      events: baseEvents,
      partLines: async function* () {},
    })
    env.rt.ctx.sessionController.page = async () => {
      await env.purgeNow()
      return { records: baseEvents.map(event => ({ event })), hasMore: false }
    }
    await env.disposeIndex()
    const found = await env.rt.searchToolsOwnChat('b', { query: 'CANARY_MID_TOOL_OUTPUT' })
    assert.deepEqual(found.lines, [], 'a session purged mid-tool-scan returns no lines')
  }

  // recallToolOutput log fallback: purge during the event scan.
  {
    const env = await midPurgeRuntime(t, {
      events: baseEvents,
      partLines: async function* () {},
    })
    env.rt.ctx.sessionController.page = async () => {
      await env.purgeNow()
      return { records: baseEvents.map(event => ({ event })), hasMore: false }
    }
    await env.disposeIndex()
    const recalled = await env.rt.recallToolOutput('b', 'call-mid')
    assert.equal(recalled.found, false, 'a session purged mid-recall is not returned')
  }
})

test('searchOwnChat drops rows purged while the IM backfill awaits', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-backfill-race-'))
  const disposers = []
  const events = Array.from({ length: 4 }, (_, seq) => imEvent(seq, 'telegram', `CANARY_BACKFILL_RACE hello ${seq}`))
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.searchOwnChat('b', 'CANARY_BACKFILL_RACE')).lines.length > 0)
  const raw = new DatabaseSync(join(home, 'chat-index.sqlite'))
  raw.exec("UPDATE messages SET via = NULL WHERE session = 's1'")
  raw.close()
  let purged = false
  let pageCalls = 0
  rt.ctx.sessionController.page = async () => {
    pageCalls += 1
    // The first read is the index catch-up before liveSessions is chosen; the second
    // is the IM backfill that awaits after liveSessions was computed.
    if (pageCalls === 2 && !purged) {
      purged = true
      const previous = rt.readOnly
      rt.readOnly = () => 'locked for the test'
      try { await rt.purgeChatIndexSessions(['s1']) } finally { rt.readOnly = previous }
    }
    return { records: events.map(event => ({ event })), hasMore: false }
  }
  const found = await rt.searchOwnChat('b', 'CANARY_BACKFILL_RACE')
  assert.equal(purged, true, 'the purge ran while the backfill waited')
  assert.deepEqual(found.lines, [], 'rows purged during the backfill are not returned')
})

test('overviewOwnChat drops counts and note preview for a session purged while notes load', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-chat-index-overview-purge-'))
  const disposers = []
  const events = [
    { seq: 0, time: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'CANARY_OVERVIEW_PURGE hello' }] } },
  ]
  const { historyEntry } = await import('../src/host/parts.js')
  const rt = {
    home,
    ctx: {
      effect: fn => disposers.push(fn()),
      sessionController: { page: async () => ({ records: events.map(event => ({ event })), hasMore: false }) },
    },
    partsOf: () => [{ sessionId: 's1', number: 1, startedAt: 0, endedAt: 10 }],
    resolveAgent: async () => ({ session: { seq: events.length } }),
    historyEntry: (event, group) => historyEntry(event, group),
    clock: time => String(time),
    warn: () => {},
  }
  install(rt)
  t.after(async () => {
    await Promise.all(disposers.splice(0).map(close => close()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  assert.ok((await rt.searchOwnChat('b', 'CANARY_OVERVIEW_PURGE')).lines.length > 0)
  const before = await rt.overviewOwnChat('b')
  assert.ok(before.parts[0].messages > 0, 'the part is counted before the purge')
  let purged = false
  rt.noteTextAsync = async () => {
    if (!purged) {
      purged = true
      const previous = rt.readOnly
      rt.readOnly = () => 'locked for the test'
      try { await rt.purgeChatIndexSessions(['s1']) } finally { rt.readOnly = previous }
    }
    return 'CANARY_OVERVIEW_NOTE secret preview'
  }
  const after = await rt.overviewOwnChat('b')
  assert.equal(purged, true, 'the purge ran while the note preview awaited')
  assert.equal(after.parts[0].hasNote, false)
  assert.equal(after.parts[0].notePreview, undefined, 'the handoff note preview is not leaked')
  assert.equal(after.parts[0].messages, 0, 'the purged part counts as empty')
  assert.equal(after.parts[0].tools, 0)
  assert.equal(after.parts[0].errors, 0)
})

test('pending purge rewrites merge entries another host wrote to chat-index-purge.json', async (t) => {
  const { rt } = runtime(t)
  rt.warn = () => {}
  await rt.purgeChatIndexSessions([])
  const purgePath = join(rt.home, 'chat-index-purge.json')
  writeFileSync(purgePath, JSON.stringify({ ids: ['s-other'], rebuild: true }), 'utf8')
  const realReadOnly = rt.readOnly
  rt.readOnly = () => 'locked for the test'
  let pending
  try {
    pending = await rt.purgeChatIndexSessions(['s-mine'])
  } finally {
    rt.readOnly = realReadOnly
  }
  assert.ok(pending.includes('s-other') && pending.includes('s-mine'), `both hosts' ids stay pending: ${JSON.stringify(pending)}`)
  const saved = JSON.parse(readFileSync(purgePath, 'utf8'))
  assert.deepEqual([...saved.ids].sort(), ['s-mine', 's-other'])
  assert.equal(saved.rebuild, true, 'the other host rebuild request is kept')
})
