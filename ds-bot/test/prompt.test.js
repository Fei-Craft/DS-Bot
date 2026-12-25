import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { manualDirectory } from '../src/host/manual-skills.js'
import { install } from '../src/host/prompt.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'
import { fakeContext } from './fake-ctx.js'
import { install as installBuiltinPacks, BUILTIN_PACKS } from '../src/host/builtin-packs.js'

// The engine capabilities a local route can have. The capability contract (`supportsSecretEnv`)
// decides whether the CLI receives per-session secrets (#3755).
const LOCAL_CAPABILITIES = new Map([
  ['local-claude-code', { engineKind: 'claude', supportsSecretEnv: true }],
  ['local-antigravity', { engineKind: 'acp', supportsSecretEnv: true }],
  ['local-codex-cli', { engineKind: 'codex', supportsSecretEnv: true }],
  ['local-acp-0', { engineKind: 'acp', supportsSecretEnv: false }],
])

function start() {
  const ctx = fakeContext()
  const bots = new Map([
    ['main', { name: 'Chief' }],
    ['worker', { name: 'Dev', instructions: 'Check files.' }],
    ['cli', { name: 'Cli', model: 'local-claude-code/opus' }],
    ['antigravity', { name: 'Agy', model: 'local-antigravity/gemini-4-neon' }],
    ['codex', { name: 'Coder', model: 'local-codex-cli/gpt' }],
    ['acp', { name: 'Acp', model: 'local-acp-0/x' }],
    ['gone', { name: 'Gone', model: 'local-codex-cli@work/gpt' }],
  ])
  const capabilityOf = (bot) => {
    const route = String(bot?.model ?? bot?.appliedModel ?? '').split('/')[0]
    const cap = LOCAL_CAPABILITIES.get(route)
    if (cap !== undefined) return { isLocalAgent: true, ...cap }
    if (route.startsWith('local-')) return { isLocalAgent: true, engineKind: null, supportsSecretEnv: false }
    return { isLocalAgent: false, engineKind: null, supportsSecretEnv: true }
  }
  const selfOf = id => (String(id).startsWith('group-') ? String(id).slice('group-'.length) : id)
  install({
    ctx,
    selfOf,
    botOf: id => bots.get(id),
    roomOf: id => id === 'room' ? {} : undefined,
    isMain: id => id === 'main',
    isGroupSession: id => String(id).startsWith('group-'),
    isLocalAgentRef: ref => String(ref ?? '').startsWith('local-'),
    localAgentCapability: bot => capabilityOf(bot),
    contextRuntime: {
      capabilitiesFor: ({ bot }) => ({ kind: capabilityOf(bot).engineKind ?? 'model' }),
    },
  })
  const identity = id => ctx.sections.get('bot-identity').text({ agent: { id } }) ?? ''
  const prompt = id => [
    ctx.sections.get('bot-team-rules').text({ agent: { id } }),
    identity(id),
  ].filter(Boolean).join('\n\n')
  return { ctx, prompt, identity }
}

test('Bots get a scoped progress rule without changing the private/group prompt prefix', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const rules = [
    '- Only for a direct user request in your own chat that needs several steps: write one short sentence of normal reply text before your first tool call, and make that tool call in the same response. Never start such a task with tools alone or end it with a promise. On long tasks, give brief factual updates only at meaningful milestones, then keep working.',
    '- For "[Work …]" or "[Reply from …]" messages, do not write plans or progress updates: use tools silently, then reply with the answer (or [PASS] when a completed work needs nothing told to the user). Simple answers do not need progress messages.',
    '- In a group chat, the group sees what you write while you work, not only your final reply. For work that takes more than a quick look, start with one short sentence on what you will do, in the same response as your first tool call. After that, write only when you find something the group should know or finish a part of the work, in a sentence or two, not at every step. End with the result. Simple answers need no updates.',
  ]
  for (const id of ['main', 'worker']) {
    for (const rule of rules) {
      assert.ok(prompt(id).split('\n').includes(rule))
      assert.equal(prompt(id).split(rule).length - 1, 1)
    }
  }
  assert.equal(prompt('group-worker'), prompt('worker'))
})

// #3755: a Bot on a local CLI is told to read `$DSH_SECRET_<NAME>`, but that variable only exists
// in DS Bot's own shell tools. It has to be pointed at a channel that actually works.
// #3755: a Bot on a local CLI is told to read `$DSH_SECRET_<NAME>`, but that variable only exists
// in DS Bot's own shell tools. The shared team rules keep the general sentence (their byte-identical
// prefix is what keeps caching across Bots), so the correction has to ride in the per-Bot section.
test('a local CLI Bot whose engine receives no secrets is told its shell lacks the variables (#3755)', (t) => {
  const { ctx, identity } = start()
  t.after(() => ctx.dispose())
  for (const id of ['acp', 'group-acp']) {
    const text = identity(id)
    assert.match(text, /never set in it/, `${id}: the reason is stated`)
    assert.match(text, /delivery="file"/, `${id}: it is pointed at a channel that works`)
    assert.match(text, /delivery="ref"/, `${id}: the host-tool handle is named too`)
    // A key the user saved earlier is not readable this way, and the note must not suggest it is.
    assert.doesNotMatch(text, /To use a saved key/, `${id}: a saved key is not promised back`)
    assert.match(text, /the user enters the value again/, `${id}: file delivery is described as a new entry`)
    assert.match(text, /Vault delivery does not change that/, `${id}: vault delivery is ruled out too`)
    assert.doesNotMatch(text, /Use it as \$DSH_SECRET/, `${id}: no positive shell instruction`)
  }
})

test('a model-backed Bot gets no such note, because its shell tools do receive the keys (#3755)', (t) => {
  const { ctx, identity, prompt } = start()
  t.after(() => ctx.dispose())
  for (const id of ['main', 'worker']) {
    assert.doesNotMatch(identity(id), /never set in it/, `${id}: no misleading note`)
    assert.doesNotMatch(identity(id), /Keys in a group chat/, `${id}: no group boundary note`)
    assert.match(prompt(id), /\$DSH_SECRET_<NAME>/, `${id}: the shared sentence still applies`)
  }
})

test('a local engine that receives per-session secrets keeps the shared wording in its own chat (#3755)', (t) => {
  const { ctx, identity, prompt } = start()
  t.after(() => ctx.dispose())
  // Claude, Antigravity and codex all receive the per-session keys from the host, so telling
  // them the shell variable is never set contradicts list_secrets and the adapter.
  for (const id of ['cli', 'antigravity', 'codex']) {
    const text = identity(id)
    assert.doesNotMatch(text, /never set in it/, `${id}: not told its shell lacks the keys`)
    assert.doesNotMatch(text, /Keys in your shell/, `${id}: no unavailable-shell note`)
    assert.doesNotMatch(text, /Keys in a group chat/, `${id}: no group note in its own chat`)
    assert.match(prompt(id), /\$DSH_SECRET_<NAME>/, `${id}: the shared sentence still applies`)
  }
})

test('a local engine that receives secrets is told group chats get none (#3755)', (t) => {
  const { ctx, identity } = start()
  t.after(() => ctx.dispose())
  for (const id of ['group-codex', 'group-cli', 'group-antigravity']) {
    const text = identity(id)
    assert.doesNotMatch(text, /never set in it/, `${id}: not told its own shell lacks the keys`)
    assert.doesNotMatch(text, /Keys in your shell/, `${id}: no unavailable-shell note`)
    assert.match(text, /Keys in a group chat/, `${id}: group boundary note`)
    assert.match(text, /In a group chat they are never set/, `${id}: the group boundary is stated`)
    assert.match(text, /ask for a key in your own chat/)
  }
})

test('an unresolved local route keeps the shared wording without any key note (#3755)', (t) => {
  const { ctx, identity, prompt } = start()
  t.after(() => ctx.dispose())
  for (const id of ['gone', 'group-gone']) {
    const text = identity(id)
    assert.doesNotMatch(text, /never set in it/, `${id}: no false claim`)
    assert.doesNotMatch(text, /Keys in your shell/, `${id}: no unavailable-shell note`)
    assert.doesNotMatch(text, /Keys in a group chat/, `${id}: no group note`)
    assert.match(prompt(id), /\$DSH_SECRET_<NAME>/, `${id}: the shared sentence stays`)
  }
})
// #3755 P1: `local-codex-cli@work` is a supported profile route, and the codex driver really does
// merge the saved keys into the process it spawns. Resolving it needs the profile list, or it
// falls back to `acp` and the Bot is told a falsehood. This goes through the real ContextRuntime
// so the missing argument is what the test catches.
test('a codex profile route is resolved as codex, so its Bot keeps the shell wording (#3755)', (t) => {
  const ctx = fakeContext()
  const state = {
    bots: { coder: { id: 'coder', name: 'Coder', model: 'local-codex-cli@work/gpt-5.1-codex' } },
    localAgents: { custom: [], profiles: [{ baseRoute: 'local-codex-cli', id: 'work', name: 'Work' }] },
  }
  const rt = { ctx, state, config: {} }
  installContextRuntime(rt)
  install({
    ...rt,
    selfOf: id => id,
    botOf: id => state.bots[id],
    roomOf: () => undefined,
    isMain: () => false,
    isLocalAgentRef: ref => String(ref ?? '').startsWith('local-'),
    localAgentCapability: (bot) => {
      const kind = rt.contextRuntime.capabilitiesFor({ bot }).kind
      return kind === 'model'
        ? { isLocalAgent: false, engineKind: null, supportsSecretEnv: true }
        : { isLocalAgent: true, engineKind: kind, supportsSecretEnv: true }
    },
    contextRuntime: rt.contextRuntime,
  })
  t.after(() => ctx.dispose())
  const bot = state.bots.coder
  assert.equal(rt.contextRuntime.capabilitiesFor({ bot }).kind, 'codex', 'the profile route runs the codex driver')
  assert.doesNotMatch(
    ctx.sections.get('bot-identity').text({ agent: { id: 'coder' } }),
    /never set in it/,
    'a codex profile Bot does receive the keys, so it keeps the shell wording',
  )
})
// #3755 P2: `capabilitiesFor` has a second branch for a Session whose provider is not on the Bot
// record — it asks the local-agent resolver instead. That branch needs the profile list too, or a
// codex profile Session is read as `acp` again.
test('a session-level target with no provider still resolves a codex profile route (#3755)', (t) => {
  const ctx = fakeContext()
  const state = {
    bots: { coder: { id: 'coder', name: 'Coder' } },
    localAgents: { custom: [], profiles: [{ baseRoute: 'local-codex-cli', id: 'work', name: 'Work' }] },
  }
  const rt = {
    ctx,
    state,
    config: {},
    selfOf: id => (id === 'sess' ? 'coder' : id),
    botOf: id => state.bots[id],
    localAgentOf: () => 'local-codex-cli@work/gpt-5.1-codex',
    isLocalAgentSession: id => id === 'sess',
    isLocalAgentRef: ref => String(ref ?? '').startsWith('local-'),
  }
  installContextRuntime(rt)
  install({ ...rt, roomOf: () => undefined, isMain: () => false, contextRuntime: rt.contextRuntime })
  t.after(() => ctx.dispose())
  assert.equal(rt.contextRuntime.capabilitiesFor('sess').kind, 'codex')
})

test('prompt and list_secrets agree on the engines that receive $DSH_SECRET_* (#3755)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-3755-prompt-secrets-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['main'],
    revision: 1,
    rooms: { r1: { id: 'r1', name: 'Room', members: ['claude', 'codex', 'grok', 'profile'], sessions: { claude: 'g-claude', codex: 'g-codex', grok: 'g-grok', profile: 'g-profile' } } },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    localAgents: { custom: [], profiles: [{ baseRoute: 'local-codex-cli', id: 'work', name: 'Work' }] },
    bots: {
      main: { id: 'main', sessionId: 'main', name: 'Chief', createdAt: 1 },
      claude: { id: 'claude', sessionId: 'claude', name: 'Claude', model: 'local-claude-code/opus', createdAt: 2 },
      agy: { id: 'agy', sessionId: 'agy', name: 'Agy', model: 'local-antigravity/gemini-4-neon', createdAt: 3 },
      codex: { id: 'codex', sessionId: 'codex', name: 'Codex', model: 'local-codex-cli/gpt-5.1-codex', createdAt: 4 },
      profile: { id: 'profile', sessionId: 'profile', name: 'Profile', model: 'local-codex-cli@work/gpt-5.1-codex', createdAt: 5 },
      grok: { id: 'grok', sessionId: 'grok', name: 'Grok', model: 'local-grok-cli/grok-4', createdAt: 6 },
    },
  }))
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home })
  await rt.load()
  for (const [id, botId] of [['g-claude', 'claude'], ['g-codex', 'codex'], ['g-grok', 'grok'], ['g-profile', 'profile']]) {
    rt.groupOwners.set(id, { botId, roomId: 'r1' })
  }
  await rt.secretEndpoint('secret-set', {
    name: 'MY_TOKEN',
    value: ['sk', 'live', 'fixture-value'].join('-'),
    scope: 'all',
    purpose: 'API',
  })
  const list = rt.teamTools.find(tool => tool.name === 'list_secrets')
  const identity = id => ctx.sections.get('bot-identity').text({ agent: { id } }) ?? ''
  const listed = id => list.execute({}, { agent: { id, session: { id } } })
  for (const id of ['claude', 'agy', 'codex', 'profile']) {
    const text = await listed(id)
    assert.match(text, /\$DSH_SECRET_MY_TOKEN/, `${id}: list_secrets promises the shell variable`)
    assert.doesNotMatch(identity(id), /never set in it/, `${id}: prompt agrees the shell has the keys`)
    assert.doesNotMatch(identity(id), /Keys in a group chat/, `${id}: own chat has no group note`)
  }
  assert.equal(rt.localAgentCapability('profile').engineKind, 'codex', 'an existing codex profile resolves')
  assert.equal(rt.localAgentCapability('profile').supportsSecretEnv, true)
  for (const id of ['g-claude', 'g-codex']) {
    const text = await listed(id)
    assert.match(text, /unavailable for local agents in group sessions/i, `${id}: group shell has no keys`)
    assert.match(identity(id), /Keys in a group chat/, `${id}: prompt states the group boundary`)
    assert.doesNotMatch(identity(id), /never set in it/, `${id}: own chat still has the keys`)
  }
  const grokList = await listed('grok')
  assert.match(grokList, /unavailable on this local agent/i, 'grok: no shell injection')
  assert.match(identity('grok'), /never set in it/, 'grok: prompt states the shell has no keys')
  assert.match(identity('g-grok'), /never set in it/, 'grok group: same unavailable-shell note')
  // Deleting the profile leaves an unresolved route: no engine capability, and no key note.
  rt.state.localAgents.profiles = []
  assert.equal(rt.localAgentCapability('profile').engineKind, null, 'a deleted profile no longer resolves')
  assert.equal(rt.localAgentCapability('profile').supportsSecretEnv, false)
  for (const id of ['profile', 'g-profile']) {
    const text = identity(id)
    assert.doesNotMatch(text, /Keys in your shell|Keys in a group chat|never set in it/, `${id}: unresolved route adds no key note`)
  }
})
test('the shared Bot prompt distinguishes user mentions from same-group delegation', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const groupRule = prompt('group-worker').split('\n').find(line => line.startsWith('- Each group has a separate conversation.'))
  assert.match(groupRule, /Group members see your messages as you work/)
  assert.match(groupRule, /The user can address members with @Name/)
  assert.match(groupRule, /Mentions in your replies are for display only/)
  assert.match(groupRule, /Use delegate_work for a concrete task or question/)
  assert.match(groupRule, /Your final answer to a delegated request goes back to its caller automatically/)
  assert.match(groupRule, /use intent "request" and put @Name for each assignee in the tool message/)
  assert.match(groupRule, /A summary of returned results is visible to the group and calls nobody/)
  assert.match(groupRule, /From outside a group use post_to_group/)
})

// 公开#1499: a Bot that is handed a saved path and finds `read` closed to a PDF has to know where to go next.
test('Bots are told how to open a PDF the user attached, once, in the shared prefix', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  for (const id of ['main', 'worker']) {
    const rule = prompt(id).split('\n').filter(line => line.startsWith('- A file the user attaches reaches you as a saved path'))
    assert.equal(rule.length, 1)
    assert.match(rule[0], /read tool opens text files only/)
    assert.match(rule[0], /scanned or not/)
    assert.match(rule[0], /office skill/)
    assert.match(rule[0], /office_render/)
    assert.match(rule[0], /never answer only that the file cannot be read/)
  }
  assert.equal(prompt('group-worker'), prompt('worker'))
})

test('every Bot can read the manual directly when no skill loader is available', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  for (const id of ['main', 'worker', 'group-worker']) {
    assert.ok(prompt(id).includes(JSON.stringify(join(manualDirectory(), 'SKILL.md'))))
    assert.match(prompt(id), /if you have no skill loader, use your read tool/)
    assert.match(prompt(id), /linked references directly/)
  }
})

test('the group relay and non-Bot sessions do not get progress instructions', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  assert.match(prompt('room'), /end your turn with an empty reply/)
  assert.doesNotMatch(prompt('room'), /progress|milestone/)
  assert.equal(prompt('outside'), '')
})

test('only Main Bot gets the ds-bot-maintenance and ds-bot-plugin-dev rules while worker and group-worker stay unchanged', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const maintenanceRule = '- When the user asks to inspect, diagnose, update, back up, migrate, or repair DS Bot itself, load the ds-bot-maintenance skill before acting, and never edit live team state or DSH files behind a running host.'
  const pluginDevRule = '- When the user asks to build, install, or attach a plugin, MCP server, reusable skill, capability pack, or extension for DS Bot, load the ds-bot-plugin-dev skill before acting.'
  const main = prompt('main')
  assert.equal(main.split(maintenanceRule).length - 1, 1)
  assert.equal(main.split(pluginDevRule).length - 1, 1)
  const worker = prompt('worker')
  assert.doesNotMatch(worker, /ds-bot-maintenance/)
  assert.doesNotMatch(worker, /ds-bot-plugin-dev/)
  assert.equal(prompt('group-worker'), worker)
})

test('Main Bot is told to give a new Bot a short role label, not a two-to-four character one', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const main = prompt('main')
  assert.match(main, /Give it a short name, a short role label, and concrete instructions\./)
  assert.doesNotMatch(main, /two-to-four/i)
})

test('Main Bot gets coordination rules with direct-work escape hatches and no retired tool names', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  const main = prompt('main')
  const worker = prompt('worker')
  const groupWorker = prompt('group-worker')
  const rules = [
    '- In your own chat with the user, hand multi-step implementation, test runs, verification, and investigations to a Bot whose role fits via delegate_work (or a group via post_to_group with intent "request"). Handle quick looks, short answers, and small fixes directly, or do the work yourself when no fitting Bot exists on the team or the user explicitly asks you to do it yourself. Inside a group chat, complete work assigned to you there.',
    '- Never take over another Bot\'s work or run its commands on your own because it is waiting on an approval or its sandbox — that bypasses the permissions the user set. Tell the user which Bot is waiting and what it needs instead; take over yourself only if the user explicitly asks you to.',
    '- If a delegated Bot appears stalled, check its status once with list_bots. If it is waiting on the user (approval, answer, pause, or verification), leave it open and report it to the user; only when the run itself is genuinely stuck and not waiting on the user, cancel that specific work reference with cancel_work (use stop_bot only if it does not stop) before reassigning to another Bot or reporting to the user, rather than redoing the work yourself.',
    '- While delegated work that returns to you, or a group request that reports back, is running, end your turn instead of polling list_bots or read_group_chat in a loop; its result returns automatically (a single status check when a Bot appears stalled is fine).',
  ]
  for (const rule of rules) {
    assert.equal(main.split(rule).length - 1, 1)
    assert.equal(worker.includes(rule), false)
    assert.equal(groupWorker.includes(rule), false)
  }
  assert.doesNotMatch(main, /\btask_start\b|\bjob_output\b/)
  assert.equal(groupWorker, worker)
})

test('ordinary Bot prompts never direct calls to team-admin tools', (t) => {
  const { ctx, prompt } = start()
  t.after(() => ctx.dispose())
  for (const id of ['worker', 'group-worker']) {
    for (const name of BUILTIN_PACKS['team-admin'].tools) assert.ok(!prompt(id).includes(name), name)
    assert.match(prompt(id), /update_bot changes your own settings/)
    assert.match(prompt(id), /change the group with update_group/)
  }
  for (const name of BUILTIN_PACKS['team-admin'].tools) assert.ok(prompt('main').includes(name), name)
})

test('role-dependent prompt guidance stays frozen until the next turn in both directions', (t) => {
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  let main = false
  const rt = { ctx, selfOf: id => id, botOf: () => ({ name: 'Writer' }), roomOf: () => undefined, isMain: () => main, isBotSession: () => true }
  installBuiltinPacks(rt)
  install(rt)
  const prompt = () => [
    ctx.sections.get('bot-team-rules').text({ agent: { id: 'worker' } }),
    ctx.sections.get('bot-identity').text({ agent: { id: 'worker' } }),
  ].filter(Boolean).join('\n\n')
  const emit = type => ctx.listeners.get('session/event')[0]({ id: 'worker' }, { type })
  for (const initial of [false, true]) {
    main = initial
    emit('turn/start')
    const before = prompt()
    main = !initial
    assert.equal(prompt(), before)
    emit('turn/end')
    emit('turn/start')
    assert.notEqual(prompt(), before)
    assert.equal(prompt().includes('create_bot'), !initial)
    emit('turn/end')
  }
})
