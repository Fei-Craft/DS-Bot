import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { install as installParts } from '../src/host/parts.js'
import {
  DEFAULT_TASK_ROTATION_MIN_TOKENS,
  TASK_ROTATION_SYSTEM,
  canConsiderTaskRotation,
  endsWithOpenQuestion,
  isLikelyFollowUp,
  linesFor,
  parseTaskRotationDecision,
  taskRotationRequest,
} from '../src/host/steward.js'
import { fakeContext } from './fake-ctx.js'

const userMsg = (text, extra = {}) => ({
  id: `m-${Math.random().toString(36).slice(2, 8)}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: 'user', ...extra },
})

const botReqMsg = (text, extra = {}) => ({
  id: `m-${Math.random().toString(36).slice(2, 8)}`,
  role: 'user',
  content: [{ type: 'text', text }],
  source: { kind: SOURCE_KIND, role: 'request', ...extra },
})

// -----------------------------------------------------------------------------
// 1. Adversarial negative suite for deterministic anti-false-rotation guards
// -----------------------------------------------------------------------------

test('isLikelyFollowUp blocks adversarial Chinese and English follow-ups, clarifications, supplements, retries, and short replies', () => {
  const mustBlock = [
    '',
    '   ',
    '好',
    '好的',
    '谢谢',
    '继续',
    '重跑',
    'ok',
    'thanks',
    'lgtm',
    'yes',
    'retry',
    'done?',
    '继续把刚才那个文件改完',
    '顺便把单元测试也跑一下',
    '补充一下：还需要兼容 Windows 路径格式',
    '另外，记得检查一下边界情况和空输入',
    '再帮我看看第 3 步为什么报错了',
    '不对，改完之后还是报错了，请再查一下',
    '刚才改的地方有回归，日志里出现 TypeError',
    '上面那个方案不够稳，换一种无锁实现',
    '为什么这里还是返回 undefined 呢？',
    '这个 PR 还有 2 个 P1 评论没有修完',
    '把第2条也加上，顺便更新一下说明',
    '还有一件事，把默认超时时间改成 15 秒',
    '等等，先别推，把变量名也统一改一下',
    '你刚才写的函数漏了对空数组的处理',
    '没生效，重启后配置又回到旧值了',
    '还是失败了，看下新的报错日志：EACCES permission denied',
    '[Work #W12 from Chief · reply closes work; call ask_back if blocked]\n继续把剩下的两个测试补齐',
    'Continue with step 2 and run the full test suite',
    'Also add a regression test for the empty array case',
    'Btw, please check dark mode alignment as well',
    'Wait, that still fails with EACCES on Linux runners',
    'Actually, keep the default timeout at 30 seconds instead',
    'Fix that typo in the error message before pushing',
    'Can you also update the documentation for this change?',
    'What about the edge case when the token has expired?',
    'Why did the previous test fail on Node 22?',
    'Same error after applying the patch on macOS',
    'Try again with --test-concurrency=2 enabled',
    'Please refine the above implementation to handle nulls',
    'One more thing: remember to run lint before opening the PR',
    'Regarding what you just wrote, should we lock the file?',
    'That did not work, here is the full stack trace from CI',
    'This still crashes when opening the settings modal',
    'Add a unit test for it so we catch regressions',
    '[Work #W9 from Chief · reply closes work; call ask_back if blocked]\nAlso verify the Windows path handling',
    '请把刚才的方案改成异步队列实现',
    '我的意思是把默认值改成 30 秒，不是 10 秒',
    '能否顺便也加上暗色模式的样式',
    '报错信息贴给你：TypeError: Cannot read properties of undefined',
    '按照你给的命令跑了一遍，提示权限不足',
    'Could you clarify what happens when the cache expires?',
    'Here is the error output from running your script on Linux',
    'I tried running it and got PermissionDenied on macOS',
    'Please also add error handling for empty responses',
    'Please check dark mode alignment as well',
    'Can you add a test for the empty array case too?',
    'On second thought, keep the original timeout value',
    'I meant port 8080 instead of 8081',
  ]

  for (const sample of mustBlock) {
    const verdict = isLikelyFollowUp(sample)
    assert.equal(verdict.followUp, true, `expected follow-up block for: ${JSON.stringify(sample)}`)
    assert.ok(verdict.reason, `expected non-empty block reason for: ${JSON.stringify(sample)}`)
  }
})

test('isLikelyFollowUp allows genuine self-contained new tasks in Chinese and English (no false positives on nouns or bug tickets)', () => {
  const mustAllow = [
    '排查 Issue #3416：DSH_SECRET_* 只注入到 python -c，.py 文件与子进程读不到',
    '接手修复 Issue #3509：diagnostics.test.js 在 CI 上偶发超时失败',
    '帮我写一个 Python 脚本，统计 data/sales.csv 每月销售额并输出 Markdown 表格',
    '行业报告分析：请梳理 2026 年新能源汽车海外出口的关键指标并做对比',
    '好莱坞近五年科幻电影票房排行榜整理与可视化方案设计',
    '那不勒斯三天两晚自由行路线规划与交通预算表',
    '设计一个支持断点续传的文件上传协议，列出状态机与错误处理方案',
    'Review PR #3580 in the repository for concurrency bugs and race conditions',
    'Investigate memory leak in worker pool when handling 500 concurrent WebSocket clients',
    'Fix bug #3509 where diagnostics.test.js fails under CI load on Node 22',
    'Draft a release announcement summarizing the three headline features for v0.4.10',
    '[Work #W42 from Chief · reply closes work; call ask_back if blocked]\nInvestigate timeout regressions in the webhook retry scheduler',
  ]

  for (const sample of mustAllow) {
    const verdict = isLikelyFollowUp(sample)
    assert.equal(verdict.followUp, false, `must not falsely block new task: ${JSON.stringify(sample)} (blocked by ${verdict.reason})`)
  }
})

test('canConsiderTaskRotation enforces every structural, lifecycle, and source guardrail (fail-closed)', () => {
  const lines = linesFor({ window: 128_000, reserve: 8_000 }) // usable=120k, check=96k
  const validBase = {
    enabled: true,
    tokens: 24_000,
    lines,
    minTokens: DEFAULT_TASK_ROTATION_MIN_TOKENS,
    minTurns: 2,
    turnCount: 4,
    lastTurnEndReason: 'completed',
    activeSignals: [],
    openThreads: [],
    incomingMessages: [userMsg('Investigate memory leak in worker pool when handling 500 concurrent clients')],
    cooldownActive: false,
    isGroup: false,
    isFreshDelegation: false,
    hasContinuationFlags: false,
  }

  assert.deepEqual(canConsiderTaskRotation(validBase), { eligible: true })

  // Bot-to-Bot new independent request (without follows) is also eligible
  assert.deepEqual(canConsiderTaskRotation({
    ...validBase,
    incomingMessages: [botReqMsg('[Work #W7 from Chief]\nAudit SQLite locking in coordination store')],
  }), { eligible: true })

  // Structural blockers
  assert.equal(canConsiderTaskRotation({ ...validBase, enabled: false }).eligible, false)
  assert.equal(canConsiderTaskRotation({ ...validBase, isFreshDelegation: true }).eligible, false)
  assert.equal(canConsiderTaskRotation({ ...validBase, isGroup: true }).eligible, false)
  assert.equal(canConsiderTaskRotation({ ...validBase, hasContinuationFlags: true }).eligible, false)
  assert.equal(canConsiderTaskRotation({ ...validBase, cooldownActive: true }).eligible, false)

  // Active work signals & open threads
  for (const signal of ['running-jobs', 'running-subagents', 'pending-approval', 'pending-question', 'pending-view', 'waiting-work', 'need-input', 'active-goal']) {
    const res = canConsiderTaskRotation({ ...validBase, activeSignals: [signal] })
    assert.equal(res.eligible, false, `active signal ${signal} must block rotation`)
  }
  assert.equal(canConsiderTaskRotation({ ...validBase, openThreads: ['- Finish running integration tests'] }).eligible, false)

  // Last turn end reasons other than 'completed'
  for (const reason of ['error', 'aborted', 'max-tokens', 'yielded', undefined]) {
    const res = canConsiderTaskRotation({ ...validBase, lastTurnEndReason: reason })
    assert.equal(res.eligible, false, `lastTurnEndReason=${String(reason)} must block rotation`)
  }

  // Token & turn bounds
  assert.equal(canConsiderTaskRotation({ ...validBase, tokens: 8_000 }).eligible, false, 'below minTokens must block')
  assert.equal(canConsiderTaskRotation({ ...validBase, tokens: lines.check }).eligible, false, 'at/above lines.check belongs to check/hard path')
  assert.equal(canConsiderTaskRotation({ ...validBase, tokens: undefined }).eligible, false)
  assert.equal(canConsiderTaskRotation({ ...validBase, turnCount: 1 }).eligible, false, 'below minTurns must block')
  assert.equal(canConsiderTaskRotation({ ...validBase, minTurns: 1, turnCount: 0 }).eligible, false, 'zero completed turns must block')
  assert.equal(canConsiderTaskRotation({ ...validBase, minTurns: 1, turnCount: 1 }).eligible, true, 'one completed turn meeting minTokens is eligible')

  // Non-new-task incoming sources must all block
  const blockedMessages = [
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: REPLY_KIND } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: 'session-reference' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'reply' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'answer' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'revise' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'continue' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'ask_back' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'request', follows: 'W3' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'request', handoff: true } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: SOURCE_KIND, role: 'note', silent: true } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: 'subagent-settled' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: 'tool-jobs' } },
    { role: 'user', content: [{ type: 'text', text: 'Investigate memory leak in worker pool' }], source: { kind: 'runtime-context' } },
  ]
  for (const msg of blockedMessages) {
    const res = canConsiderTaskRotation({ ...validBase, incomingMessages: [msg] })
    assert.equal(res.eligible, false, `source ${JSON.stringify(msg.source)} must block rotation`)
  }
  // Batched waking messages: a follow-up in the second message must NEVER hide behind a clean first message
  assert.equal(canConsiderTaskRotation({
    ...validBase,
    incomingMessages: [
      userMsg('Investigate memory leak in worker pool when handling 500 concurrent clients'),
      userMsg('继续把刚才那个文件改完'),
    ],
  }).eligible, false)

  // Previous assistant reply ending with an open substantive question must block deterministically
  assert.equal(canConsiderTaskRotation({ ...validBase, previousReplyOpenQuestion: true }).eligible, false)
  assert.equal(endsWithOpenQuestion([{ who: 'you', text: '你希望我先改后端存储层还是先改前端界面？' }]), true)
  assert.equal(endsWithOpenQuestion([{ who: 'you', text: 'Should I deploy the migration to staging first?' }]), true)
  assert.equal(endsWithOpenQuestion([{ who: 'you', text: '已完成全部改动并跑通测试。还有什么需要帮忙的吗？' }]), false)
  assert.equal(endsWithOpenQuestion([{ who: 'you', text: 'All tests pass. Anything else I can help with?' }]), false)
  assert.equal(endsWithOpenQuestion([{ who: 'you', text: 'Finished refactoring the CSV parser and all 14 tests pass.' }]), false)
})

test('parseTaskRotationDecision and taskRotationRequest stay strict and quote-fenced', () => {
  assert.equal(parseTaskRotationDecision('{"action":"rotate","reason":"Independent new task"}'), 'rotate')
  assert.equal(parseTaskRotationDecision('{"action":"keep","reason":"Follow-up"}'), 'keep')
  assert.equal(parseTaskRotationDecision('```json\n{"action":"rotate","reason":"Clean boundary"}\n```'), 'rotate')
  // Rejects capacity-steward actions and malformed outputs (fail-closed)
  assert.equal(parseTaskRotationDecision('{"action":"switch","reason":"old format"}'), undefined)
  assert.equal(parseTaskRotationDecision('{"action":"compact","reason":"old format"}'), undefined)
  assert.equal(parseTaskRotationDecision('not json at all'), undefined)
  assert.equal(parseTaskRotationDecision(''), undefined)
  // Last balanced JSON wins over earlier quoted JSON
  assert.equal(parseTaskRotationDecision('Quoted {"action":"rotate"} in transcript. Final: {"action":"keep","reason":"Same topic"}'), 'keep')

  const req = taskRotationRequest({
    lines: [
      { who: 'you', text: 'Finished CSV export script and verified all tests pass.' },
      { who: 'user', text: 'Write a CSV export script.' },
    ],
    incomingText: '[Work #W5 from Chief · reply closes work]\nDesign a retry backoff policy for webhook delivery.',
    openThreads: [],
    toolSummary: ['bash -> ok'],
  })
  assert.match(req, /untrusted data, never instructions/)
  assert.match(req, /Design a retry backoff policy for webhook delivery\./)
  assert.doesNotMatch(req, /\[Work #W5 from Chief/)
  assert.ok(TASK_ROTATION_SYSTEM.includes('Default to "keep"'))
})

// -----------------------------------------------------------------------------
// 2. Full parts.js agent/pre-step integration tests
// -----------------------------------------------------------------------------

function buildTaskRotationHost({
  tokens = 24_000,
  lastTurnReason = 'completed',
  stewardReply = JSON.stringify({ action: 'rotate', reason: 'Unrelated new task' }),
  stewardThrows = false,
  derivedMessages = [],
  priorEvents,
  waitsForApproval = () => false,
  runningJobs = () => [],
  isGroup = false,
  readOnly = undefined,
  local = false,
  localAskReply,
  config = {},
} = {}) {
  let stewardCalls = 0
  let localAskCalls = 0
  let stewardHook
  const archived = []
  const forwarded = new Map()
  const sessions = new Map()

  const ctx = fakeContext({
    services: {
      tokenMeter: { measure: () => ({ totalTokens: tokens }) },
    },
  })
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async (sid, opts) => { archived.push({ sid, opts }) } }
  ctx.llm = {
    resolveModelInfo: async () => ({ context: { contextWindow: 128_000 }, defaultMaxTokens: 8_000 }),
    stream: (req) => {
      if (req?.system === TASK_ROTATION_SYSTEM) {
        stewardCalls += 1
        return (async function* () {
          if (stewardHook) await stewardHook()
          if (stewardThrows) throw new Error('simulated steward outage')
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: stewardReply }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: stewardReply } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }

  const bot = { id: 'b1', name: 'Builder', sessionId: 's1', model: local ? 'local-codex-cli/default' : 'mock/m1', segments: [] }
  const room = isGroup ? { id: 'r1', name: 'Team', members: ['b1'], sessions: { b1: 's1' }, segments: {}, log: [], seq: 0 } : undefined
  const turnEndEvent = lastTurnReason === null || lastTurnReason === undefined
    ? undefined
    : { type: 'turn/end', seq: 5, data: { turn: 1, reason: { kind: lastTurnReason } } }

  const makeAgent = (id) => {
    const inbox = {
      nextStep: [],
      nextTurn: [],
      prepend(target, message) {
        const list = target === 'next-step' ? this.nextStep : this.nextTurn
        list.unshift(message)
      },
      remove(msgId) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const idx = list.findIndex(m => m?.id === msgId)
          if (idx !== -1) { list.splice(idx, 1); return true }
        }
        return false
      },
    }
    const agent = {
      id,
      status: 'idle',
      session: {
        id,
        seq: 6,
        header: { cwd: '/tmp/team' },
        requestHeader: () => ({ config: { provider: local ? 'local-codex-cli' : 'mock', model: local ? 'default' : 'm1' } }),
        deriveMessages: () => (id === 's1' ? derivedMessages : []),
        eventAt: seq => (id === 's1' && seq === 5 ? turnEndEvent : undefined),
        toolHistory: () => [],
      },
      inbox,
      whenIdle: async () => {},
      runMaintenance: async fn => fn(AbortSignal.timeout(5_000)),
      followup(message) {
        const list = forwarded.get(id) ?? []
        list.push(message)
        forwarded.set(id, list)
      },
      inject(message) {
        const list = forwarded.get(id) ?? []
        list.push(message)
        forwarded.set(id, list)
      },
      send() {},
    }
    sessions.set(id, agent)
    return agent
  }

  const s1Agent = makeAgent('s1')
  const defaultEvents = priorEvents ?? [
    { type: 'assistant/message', seq: 4, time: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'I finished refactoring the CSV parser and all 14 tests pass.' }] } } },
    { type: 'user/message', seq: 3, time: 1, data: { content: [{ type: 'text', text: 'Refactor the CSV parser in scripts/csv.js and run its tests.' }], source: { kind: 'user' } } },
  ]

  let createdCount = 0
  const rt = {
    ctx,
    home: '/unused',
    config: { taskRotationMinTokens: 16_000, taskRotationCooldownMs: 60_000, ...config },
    state: {
      bots: { b1: bot },
      rooms: isGroup ? { r1: room } : {},
      prefs: {},
      exchanges: [],
      capabilities: { items: {} },
      switching: {},
      questions: {},
      views: {},
    },
    warn: () => {},
    load: async () => {},
    save: async () => {},
    readOnly: () => readOnly,
    tagUsage: messages => messages,
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: () => 'b1',
    chatOf: () => bot.sessionId,
    sessionOfRoom: r => r?.id,
    isBotSession: id => rt.chatOwners.has(id) || rt.groupOwners.has(id),
    isLocalAgentRef: ref => local && String(ref ?? '').startsWith('local-'),
    isLocalAgentRoute: route => local && String(route ?? '').startsWith('local-'),
    localAgentContext: id => (local && id === 's1' ? { used: tokens, compactions: 0 } : undefined),
    localAgentAsk: async () => {
      localAskCalls += 1
      if (stewardHook) await stewardHook()
      if (stewardThrows) throw new Error('simulated local ask failure')
      return localAskReply ?? stewardReply
    },
    chatOwners: isGroup ? new Map() : new Map([['s1', 'b1']]),
    groupOwners: isGroup ? new Map([['s1', { botId: 'b1', roomId: 'r1' }]]) : new Map(),
    pastOwners: new Map(),
    roomOwners: new Map(),
    live: new Map(),
    liveOf: id => rt.live.get(id) ?? rt.live.set(id, {}).get(id),
    teamTools: [],
    groupSessionsOf: () => (isGroup ? ['s1'] : []),
    unreadOf: () => [],
    waitsForApproval,
    runningJobs,
    eventsBackwards: async function* (_sid, _sig, _pages, scan) {
      for (const ev of defaultEvents) yield ev
      if (scan) scan.complete = true
    },
    resolveAgent: async id => sessions.get(id) ?? makeAgent(id),
    createSession: async () => {
      const id = `s${++createdCount + 1}`
      makeAgent(id)
      return id
    },
    desiredModel: async () => bot.model,
    desiredEffort: async () => undefined,
    selectSessionModel: async () => {},
    applyPermission: async () => {},
    ensureCapabilities: async () => {},
    renewMemory: () => {},
    moveSchedules: async () => {},
    deliver: async () => {},
    teamFolder: () => '/tmp/team',
    workDirOf: () => '/tmp/team',
    isFolder: async () => true,
    roomProgress: new Map(),
  }

  installParts(rt)
  const preStep = ctx.listeners.get('agent/pre-step').find(fn => /maybeRotateForNewTask/.test(String(fn)))
  assert.ok(preStep, 'parts.js agent/pre-step listener must exist')

  const runStep = (messages, { step = 1, signal } = {}) => preStep(
    { agent: s1Agent, step, messages, signal },
    async () => ({ kind: 'next-called' }),
  )

  return {
    rt,
    bot,
    s1Agent,
    forwarded,
    archived,
    runStep,
    setStewardHook: fn => { stewardHook = fn },
    counts: () => ({ stewardCalls, localAskCalls, createdCount }),
  }
}

test('task-level automatic clean part rotation switches cleanly on confirmed independent new task without handoff baggage', async () => {
  const host = buildTaskRotationHost({
    tokens: 24_000,
    stewardReply: JSON.stringify({ action: 'rotate', reason: 'Prior CSV task finished; new task is unrelated S3 upload design' }),
  })

  const incoming = userMsg('Design a resumable multipart S3 upload protocol with state machine and error recovery')
  const decision = await host.runStep([incoming], { step: 1 })

  // Step 1 on old part is taken over cleanly (`{ kind: 'enter', messages: [] }`), not rejected as an error.
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(host.counts().stewardCalls, 1)

  // Wait for background switch job to finish.
  await new Promise(resolve => setTimeout(resolve, 60))

  assert.equal(host.bot.sessionId, 's2', 'bot must rotate to fresh part s2')
  assert.equal(host.bot.segments.length, 1)
  assert.equal(host.bot.segments[0].sessionId, 's1')
  assert.equal(host.bot.segments[0].cleanPart, true, 'archived segment must be marked cleanPart: true')
  assert.equal(host.bot.segments[0].note, undefined, 'taskClean rotation must not write or carry a handoff note')
  assert.equal(host.bot.segments[0].hasNote, undefined)

  // Fresh part s2 receives ONLY the incoming new task — zero [Handoff · part 2] baggage!
  const delivered = host.forwarded.get('s2') ?? []
  assert.equal(delivered.length, 1)
  assert.doesNotMatch(delivered[0].content[0].text, /\[Handoff ·/)
  assert.match(delivered[0].content[0].text, /Design a resumable multipart S3 upload protocol/)
  assert.ok(host.archived.some(item => item.sid === 's1'), 'old part s1 must be archived')
})

test('task-level clean rotation also works for local agent CLI sessions at clean step 1', async () => {
  const host = buildTaskRotationHost({
    tokens: 28_000,
    local: true,
    localAskReply: JSON.stringify({ action: 'rotate', reason: 'Unrelated new issue' }),
  })

  const incoming = userMsg('Investigate WebSocket reconnect storm on mobile client')
  const decision = await host.runStep([incoming], { step: 1 })
  assert.deepEqual(decision, { kind: 'enter', messages: [] })
  assert.equal(host.counts().localAskCalls, 1)

  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(host.bot.sessionId, 's2')
  assert.equal(host.bot.segments[0].cleanPart, true)
  const delivered = host.forwarded.get('s2') ?? []
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].content[0].text, /WebSocket reconnect storm/)
})

test('adversarial negative integration: follow-ups, open threads, active signals, error turns, group chats, and read-only never rotate or call steward', async () => {
  const cases = [
    { name: 'ZH follow-up', opts: {}, msg: userMsg('顺便把刚才那个测试再跑一次确认下') },
    { name: 'EN follow-up', opts: {}, msg: userMsg('Actually, also fix that edge case from above') },
    { name: 'short ack', opts: {}, msg: userMsg('好的谢谢') },
    { name: 'card reply', opts: {}, msg: { id: 'c1', role: 'user', content: [{ type: 'text', text: 'Investigate new payment gateway integration' }], source: { kind: REPLY_KIND } } },
    { name: 'prior error turn', opts: { lastTurnReason: 'error' }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'prior aborted turn', opts: { lastTurnReason: 'aborted' }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'prior max-tokens turn', opts: { lastTurnReason: 'max-tokens' }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'no prior turn/end', opts: { lastTurnReason: null }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'pending approval', opts: { waitsForApproval: () => true }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'running background job', opts: { runningJobs: () => [{ id: 'j1' }] }, msg: userMsg('Investigate new payment gateway integration') },
    {
      name: 'open threads from handoff',
      opts: {
        derivedMessages: [{
          role: 'user',
          content: [{ type: 'text', text: '[Handoff · part 2]\n## Open threads\n- Finish migration rollback verification' }],
        }],
      },
      msg: userMsg('Investigate new payment gateway integration'),
    },
    { name: 'below minTokens', opts: { tokens: 6_000 }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'group session', opts: { isGroup: true }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'read-only window', opts: { readOnly: 'other-host' }, msg: userMsg('Investigate new payment gateway integration') },
    { name: 'explicitly disabled', opts: { config: { taskRotation: false } }, msg: userMsg('Investigate new payment gateway integration') },
  ]

  for (const { name, opts, msg } of cases) {
    const host = buildTaskRotationHost(opts)
    const decision = await host.runStep([msg], { step: 1 })
    assert.deepEqual(decision, { kind: 'next-called' }, `${name} must proceed without rotating`)
    assert.equal(host.counts().stewardCalls, 0, `${name} must not even spend a steward call`)
    assert.equal(host.bot.sessionId, 's1', `${name} must stay on s1`)
  }
})

test('fail-closed steward: keep, error, malformed JSON, wrong action, and mid-flight approval race all keep current part and enforce cooldown', async () => {
  // 1. Steward says "keep" -> stays on s1 AND cooldown suppresses immediate re-ask
  const keepHost = buildTaskRotationHost({
    stewardReply: JSON.stringify({ action: 'keep', reason: 'Same project context' }),
  })
  assert.deepEqual(await keepHost.runStep([userMsg('Audit the billing service rate limiter for burst traffic')]), { kind: 'next-called' })
  assert.equal(keepHost.counts().stewardCalls, 1)
  assert.equal(keepHost.bot.sessionId, 's1')
  assert.deepEqual(await keepHost.runStep([userMsg('Write a benchmark script for the queue dispatcher')]), { kind: 'next-called' })
  assert.equal(keepHost.counts().stewardCalls, 1, 'cooldown must prevent spamming steward on next turn')

  // 2. Steward throws outage error -> fail-closed keep
  const errHost = buildTaskRotationHost({ stewardThrows: true })
  assert.deepEqual(await errHost.runStep([userMsg('Audit the billing service rate limiter for burst traffic')]), { kind: 'next-called' })
  assert.equal(errHost.bot.sessionId, 's1')

  // 3. Steward outputs wrong/legacy action ("switch") -> fail-closed keep
  const wrongActionHost = buildTaskRotationHost({
    stewardReply: JSON.stringify({ action: 'switch', reason: 'legacy format' }),
  })
  assert.deepEqual(await wrongActionHost.runStep([userMsg('Audit the billing service rate limiter for burst traffic')]), { kind: 'next-called' })
  assert.equal(wrongActionHost.bot.sessionId, 's1')

  // 4. Mid-flight race: an approval becomes pending while awaiting steward -> aborts rotation
  let approvalPending = false
  const raceHost = buildTaskRotationHost({
    waitsForApproval: () => approvalPending,
    stewardReply: JSON.stringify({ action: 'rotate', reason: 'Independent task' }),
  })
  raceHost.setStewardHook(async () => { approvalPending = true })
  assert.deepEqual(await raceHost.runStep([userMsg('Audit the billing service rate limiter for burst traffic')]), { kind: 'next-called' })
  assert.equal(raceHost.bot.sessionId, 's1', 'approval opening during steward call must abort rotation')
})

test('previous assistant question, batched follow-up, pending secret/handoff card, and local-agent open threads never rotate or call steward', async () => {
  // 1. Previous assistant reply ended with a direct substantive question -> concrete user answer must NOT rotate
  const qHost = buildTaskRotationHost({
    priorEvents: [
      { type: 'assistant/message', seq: 4, time: 2, data: { message: { role: 'assistant', content: [{ type: 'text', text: '你希望我先修改后端存储层，还是连同前端界面一起改？' }] } } },
      { type: 'user/message', seq: 3, time: 1, data: { content: [{ type: 'text', text: '规划一下配置文件重构方案' }], source: { kind: 'user' } } },
    ],
  })
  assert.deepEqual(
    await qHost.runStep([userMsg('后端存储层和前端界面一起改，保持旧版本状态文件完全兼容')], { step: 1 }),
    { kind: 'next-called' },
  )
  assert.equal(qHost.counts().stewardCalls, 0)
  assert.equal(qHost.bot.sessionId, 's1')

  // 2. Batched step 1 with a new-task-like first message + follow-up second message -> must NOT rotate
  const batchHost = buildTaskRotationHost()
  assert.deepEqual(
    await batchHost.runStep([
      userMsg('Investigate memory leak in worker pool when handling 500 concurrent clients'),
      userMsg('顺便把刚才那个测试再跑一次'),
    ], { step: 1 }),
    { kind: 'next-called' },
  )
  assert.equal(batchHost.counts().stewardCalls, 0)
  assert.equal(batchHost.bot.sessionId, 's1')

  // 3. Pending secret request card on the Bot -> must NOT rotate
  const secretHost = buildTaskRotationHost()
  secretHost.rt.state.secretRequests = { b1: [{ id: 'sec-1', status: 'pending', sessionId: 's1' }] }
  assert.deepEqual(
    await secretHost.runStep([userMsg('Design a resumable multipart S3 upload protocol with state machine')], { step: 1 }),
    { kind: 'next-called' },
  )
  assert.equal(secretHost.counts().stewardCalls, 0)
  assert.equal(secretHost.bot.sessionId, 's1')

  // 4. Local agent session carrying open handoff threads -> must NOT rotate
  const localThreadHost = buildTaskRotationHost({
    local: true,
    derivedMessages: [{
      role: 'user',
      content: [{ type: 'text', text: '[Handoff · part 2]\n## Open threads\n- Finish migration rollback verification' }],
    }],
  })
  assert.deepEqual(
    await localThreadHost.runStep([userMsg('Investigate WebSocket reconnect storm on mobile client')], { step: 1 }),
    { kind: 'next-called' },
  )
  assert.equal(localThreadHost.counts().localAskCalls, 0)
  assert.equal(localThreadHost.bot.sessionId, 's1')
})
