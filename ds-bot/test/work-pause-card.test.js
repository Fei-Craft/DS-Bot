import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { inboxSummary } from '../src/shared/inbox-text.js'
import { fakeContext } from './fake-ctx.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const all = (tree, match, out = []) => {
  if (Array.isArray(tree)) { for (const child of tree) all(child, match, out); return out }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  all(tree.children ?? [], match, out)
  return out
}

const textOf = node => (node == null || typeof node === 'boolean' ? ''
  : typeof node !== 'object' ? String(node)
    : Array.isArray(node) ? node.map(textOf).join('') : textOf(node.children ?? []))

async function loadWorkPause() {
  const code = await loadClientBundle(
    "export { WorkPauseCard, WorkPauseDock, pauseMetaFor, pauseReasonFor, pauseTitleFor } from './src/client/work-pause-card.js'\n"
    + "export { installLocale, registerLocalePack } from './src/client/i18n.js'\n"
    + "export { ZH } from './src/client/locales/zh.js'",
  )
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  return { harness, ...mod.exports }
}

const roster = {
  byId: {
    agy1: { id: 'agy1', name: 'agy1' },
    engB: { id: 'engB', name: 'Engineer B' },
    other: { id: 'other', name: 'Other' },
  },
}

test('pauseTitleFor and pauseMetaFor distinguish delegations from single-Bot paused tasks', async () => {
  const { pauseTitleFor, pauseMetaFor } = await loadWorkPause()

  assert.equal(pauseTitleFor({ from: 'agy1', to: 'engB' }, roster), 'Paused delegation from agy1 to Engineer B')
  assert.equal(pauseMetaFor({ from: 'agy1', to: 'engB' }, roster), 'agy1 → Engineer B')

  assert.equal(pauseTitleFor({ kind: 'ask_back', from: 'agy1', to: 'engB' }, roster), 'Paused question from Engineer B to agy1')

  // Single-Bot / foreground work has no caller; never fabricate "a Bot".
  assert.equal(pauseTitleFor({ from: null, to: 'agy1' }, roster), 'Paused task for agy1')
  assert.equal(pauseMetaFor({ from: null, to: 'agy1' }, roster), 'agy1')

  // A deleted caller id is still a delegation.
  assert.equal(pauseTitleFor({ from: 'deleted-bot', to: 'agy1' }, roster), 'Paused delegation from a Bot to agy1')
  assert.equal(pauseMetaFor({ from: 'deleted-bot', to: 'agy1' }, roster), 'a Bot → agy1')

  assert.equal(pauseTitleFor({ from: null, to: null }, roster), 'Paused task')
  assert.equal(pauseMetaFor({ from: null, to: null }, roster), '')
})

test('pauseReasonFor maps every active and legacy pause reason to plain language', async () => {
  const { pauseReasonFor } = await loadWorkPause()

  assert.equal(
    pauseReasonFor({ reason: 'delivery_status_unreadable', code: 'coordination/dispatch-timeout', timeoutMs: 30_000 }),
    'Timed out checking task status (30s)',
  )
  assert.equal(
    pauseReasonFor({ reason: 'delivery_status_unreadable', detail: { code: 'coordination/dispatch-timeout' } }),
    'Timed out checking task status',
  )
  assert.equal(
    pauseReasonFor({ reason: 'delivery_status_unreadable' }),
    'Could not read task status',
  )
  assert.equal(pauseReasonFor({ reason: 'session_log_corrupt' }), 'Session log looks damaged')
  assert.equal(pauseReasonFor({ reason: 'delivery_history_truncated' }), 'History too long to confirm whether delivery ran')
  assert.equal(pauseReasonFor({ reason: 'interrupted_tools' }), 'Tool call was interrupted')
  assert.equal(pauseReasonFor({ reason: 'interrupted_turn' }), 'Reply was interrupted')
  assert.equal(pauseReasonFor({ reason: 'repeated_restart_interruption' }), 'Interrupted by repeated restarts')
  assert.equal(pauseReasonFor({ reason: 'linked_task_needs_verification' }), 'Linked task needs confirmation')
  assert.equal(pauseReasonFor({ reason: 'no_progress', bounces: 3 }), 'Repeated 3 times without progress')
  assert.equal(pauseReasonFor({ reason: 'no_progress' }), 'Repeated without progress')

  for (const reason of [
    'interrupted_delivery',
    'yielded_before_restart',
    'claimed_before_restart',
    'yielded_after_restart',
    'delivery_adoption_failed',
    'delivery_state_ambiguous',
    'delivery_attempt_unpersisted',
    'parked_delivery_missing_from_inbox',
    'queued_delivery_adopt_failed',
  ]) {
    assert.equal(pauseReasonFor({ reason }), 'Delivery was interrupted; status unclear', `reason=${reason}`)
  }

  assert.equal(pauseReasonFor({ reason: 'idle_loop' }), 'Went back and forth without running work tools')
  assert.equal(pauseReasonFor({ reason: 'ask_back_limit', rounds: 4 }), 'Asked back 4 times without resolving')
  assert.equal(pauseReasonFor({ reason: 'rework_limit', bounces: 5 }), 'Repeated 5 consecutive hand-offs since your last message')
  assert.equal(pauseReasonFor({ reason: 'something_new' }), 'Paused for your decision')
})

test('WorkPauseCard omits empty goal boxes and WorkPauseDock enables scroll capping for 2+ cards', async () => {
  const { harness, WorkPauseDock } = await loadWorkPause()
  const useRoster = pick => pick(roster)
  const actions = {}

  const single = {
    id: 'fg:agy1',
    ref: null,
    from: null,
    to: 'agy1',
    reason: 'delivery_status_unreadable',
    code: 'coordination/dispatch-timeout',
    timeoutMs: 30_000,
    goal: '   ',
  }
  const treeOne = harness.render(harness.React.createElement(WorkPauseDock, {
    sessionId: 'agy1',
    useRoster,
    useWork: pick => pick({ paused: [single, { id: 'w-other', from: 'other', to: 'engB', reason: 'paused', goal: 'Unrelated' }] }),
    actions,
  }))
  assert.equal(treeOne.props.className, 'bt-work-pause-dock')
  assert.equal(all(treeOne, n => n.props?.className === 'bt-work-pause-goal').length, 0)
  const textOne = textOf(treeOne)
  assert.match(textOne, /Paused task for agy1/)
  assert.match(textOne, /Timed out checking task status \(30s\)/)
  assert.doesNotMatch(textOne, /a Bot/)
  assert.doesNotMatch(textOne, /View chat/)

  const treeMany = harness.render(harness.React.createElement(WorkPauseDock, {
    sessionId: 'agy1',
    useRoster,
    useWork: pick => pick({
      paused: [
        single,
        { id: 'w-177', ref: 'W177', from: 'agy1', to: 'engB', reason: 'interrupted_tools', goal: 'Investigate #3466' },
      ],
    }),
    actions,
  }))
  assert.equal(treeMany.props.className, 'bt-work-pause-dock bt-work-pause-dock-scroll')
  assert.equal(all(treeMany, n => n.props?.className === 'bt-work-pause-goal').length, 1)
  assert.match(textOf(treeMany), /View chat/)
  assert.match(textOf(treeMany), /Investigate #3466/)
})

test('ZH locale translates single-Bot title and timeout reason naturally', async () => {
  const { installLocale, registerLocalePack, ZH, pauseTitleFor, pauseReasonFor } = await loadWorkPause()
  registerLocalePack('zh', { dict: ZH })
  const dicts = new Map()
  installLocale({
    dicts,
    register: (ns, langOrMap, maybeDict) => {
      let byLang = dicts.get(ns)
      if (!byLang) { byLang = new Map(); dicts.set(ns, byLang) }
      if (typeof langOrMap === 'string') {
        byLang.set(langOrMap.toLowerCase(), maybeDict)
      } else {
        for (const [k, v] of Object.entries(langOrMap)) byLang.set(k.toLowerCase(), v)
      }
      return () => {}
    },
    bind: ns => (key, params) => {
      const text = dicts.get(ns)?.get('zh')?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (m, name) => (name in params ? String(params[name]) : m)) : text
    },
    getLocale: () => ({ active: 'zh', locales: [] }),
    subscribe: () => () => {},
  })
  assert.equal(pauseTitleFor({ from: null, to: 'agy1' }, roster), '已暂停 agy1 的任务')
  assert.equal(
    pauseReasonFor({ reason: 'delivery_status_unreadable', code: 'coordination/dispatch-timeout', timeoutMs: 30_000 }),
    '检查任务状态超时（30 秒），请确认是否继续',
  )
  assert.equal(pauseReasonFor({ reason: 'interrupted_tools' }), '工具调用被中断，请确认是否继续')
})

test('inboxSummary labels single-Bot paused tasks without claiming a hand-off', () => {
  const id = (k, p = {}) => k.replace(/\{(\w+)\}/g, (_, n) => String(p[n] ?? ''))
  const names = { agy1: 'agy1', engB: 'Engineer B' }
  assert.equal(
    inboxSummary({ kind: 'paused', to: 'agy1', delegated: false, text: '' }, id, k => names[k]),
    'Task for agy1 paused',
  )
  assert.equal(
    inboxSummary({ kind: 'paused', delegated: false, text: 'Nightly sync' }, id, k => names[k]),
    'Task paused · Nightly sync',
  )
  assert.equal(
    inboxSummary({ kind: 'paused', to: 'engB', text: 'Which branch?' }, id, k => names[k]),
    'Hand-off to Engineer B paused · Which branch?',
  )
})

test('pausedWorksView and inboxView omit raw internal detail.message errors and project timeout metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-work-pause-'))
  let rt
  try {
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['agy1'],
      revision: 1,
      bots: {
        agy1: { id: 'agy1', sessionId: 'session-agy1', name: 'agy1', role: 'Lead', instructions: '', createdAt: 1 },
        engB: { id: 'engB', sessionId: 'session-engB', name: 'Engineer B', role: 'Dev', instructions: '', createdAt: 2 },
      },
      rooms: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      views: {},
      secretRequests: {},
      works: {},
    }))
    rt = createRuntime(fakeContext(), { home: dir })
    await rt.load()
    const db = rt.coordDb
    const { work: fg } = db.ensureForegroundWork({ botId: 'agy1', sessionId: 'session-agy1' })
    db.pauseWork(fg.workId, {
      status: 'needs_verification',
      reason: 'delivery_status_unreadable',
      detail: {
        sessionId: 'session-agy1',
        code: 'coordination/dispatch-timeout',
        timeoutMs: 30_000,
        message: 'Delivery status check for session-agy1 did not finish within 30000ms',
      },
    })
    const { work: child } = db.createWork({
      workId: 'w-177',
      botId: 'engB',
      kind: 'task',
      title: 'Fix startup crash #3466',
      parentWorkId: fg.workId,
      originKind: 'bot',
      sessionId: 'session-engB',
    })
    db.pauseWork(child.workId, {
      status: 'needs_verification',
      reason: 'interrupted_tools',
      detail: { message: 'internal diagnostic must stay hidden' },
    })

    const paused = rt.pausedWorksView()
    const fgItem = paused.find(item => item.id === fg.workId)
    const childItem = paused.find(item => item.id === child.workId)
    assert.ok(fgItem)
    assert.equal(fgItem.from, null)
    assert.equal(fgItem.fromName, null)
    assert.equal(fgItem.to, 'agy1')
    assert.equal(fgItem.toName, 'agy1')
    assert.equal(fgItem.status, 'needs_verification')
    assert.equal(fgItem.workKind, 'foreground')
    assert.equal(fgItem.code, 'coordination/dispatch-timeout')
    assert.equal(fgItem.timeoutMs, 30_000)
    assert.equal(fgItem.goal, '', 'raw delivery status timeout error must not appear as goal')

    assert.ok(childItem)
    assert.equal(childItem.from, 'agy1')
    assert.equal(childItem.fromName, 'agy1')
    assert.equal(childItem.goal, 'Fix startup crash #3466')
    assert.equal(childItem.reason, 'interrupted_tools')

    const inboxItems = rt.inboxView().items
    const fgInbox = inboxItems.find(item => item.ref === fg.workId)
    const childInbox = inboxItems.find(item => item.ref === child.workId)
    assert.equal(fgInbox.delegated, false)
    assert.equal(fgInbox.text, '')
    assert.equal(childInbox.delegated, undefined)
    assert.equal(childInbox.text, 'Fix startup crash #3466')
  } finally {
    await rt?.dispose?.()
    await rt?.close?.()
    rmSync(dir, { recursive: true, force: true })
  }
})
