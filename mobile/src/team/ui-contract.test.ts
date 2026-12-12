import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanPreview, handoffTitleOf, relayReplyText, roundEventText, settledFormFieldValue, settledQuestionPicks, settledViewReplies, settledViewValues, stripLongNote } from '../screens/chat/settled.ts'
import { setLang, weekdayShort } from '../ui/i18n.ts'
import { roomTitle, workPhrase } from '../ui/phrases.ts'

test('settledQuestionPicks preserves option letters and custom slot from host answer item', () => {
  // Exact shape emitted by ds-bot/src/host/parts.js displayItems for kind: 'answer' (ask_user)
  const answerItem = {
    kind: 'answer' as const,
    at: 1794466440000,
    questions: [{
      id: 'q1',
      question: '从哪里开始?',
      options: [
        { label: '读 AGENTS.md, 公开仓 AGENTS.md, CONTRIBUTING.md' },
        { label: '先看线上 CI 状态' },
        { label: '直接检查发版脚本' },
      ],
      multiSelect: false,
    }],
    answers: [{ id: 'q1', selected: ['先看线上 CI 状态'], custom: '顺便看 release.yml' }],
  }
  const picks = settledQuestionPicks(answerItem.questions[0], answerItem.answers[0])
  assert.deepEqual(picks, [
    { label: '先看线上 CI 状态', letter: 'B' },
    { label: '顺便看 release.yml', letter: 'D' },
  ])
})

test('handoffTitleOf decodes host browser_handoff answer reasons in both languages', () => {
  // Exact shape emitted by ds-bot/src/host/parts.js readReply for answer_to_pending_handoff
  const handoff = { callId: 'call_1', reason: 'verification', note: '', outcome: 'done' as const }
  setLang('zh')
  assert.equal(handoffTitleOf(handoff.reason), '需要验证')
  assert.equal(handoffTitleOf('confirmation'), '需要确认')
  assert.equal(handoffTitleOf('other'), '请接手浏览器')
  setLang('en')
  assert.equal(handoffTitleOf(handoff.reason), 'Verification needed')
  assert.equal(handoffTitleOf('confirmation'), 'Confirmation needed')
  assert.equal(handoffTitleOf('other'), 'Your turn in the browser')
  setLang('system')
})

test('a settled confirmation keeps its recorded body and answer inputs', () => {
  const view = { type: 'stack', children: [
    { type: 'text', text: 'Review the release before publishing.' },
    { type: 'confirm', id: 'publish', confirmLabel: 'Publish' },
  ] }
  const inputs = { rollout: 50 }
  const answer = { id: 'approval', action: 'publish', values: { confirmed: true, inputs } }
  assert.deepEqual(settledViewReplies({
    views: [{ id: 'approval', title: 'Release approval', view }],
    answers: [answer],
  }), [{ id: 'approval', title: 'Release approval', view, detail: 'Publish', answer }])
})

test('settled forms and options replay complete values only on the answered node', () => {
  const note = 'Please confirm the release notes. '.repeat(10).trim()
  const form = { type: 'form', id: 'release', fields: [{ id: 'note', label: 'Note', multiline: true }] }
  const options = { type: 'options', id: 'lanes', options: [{ label: 'Ship now' }], multi: true, allowCustom: true }
  const selected = ['Ship now', 'After approval']
  const [formReply, optionsReply] = settledViewReplies({
    views: [{ id: 'form', title: 'Release', view: form }, { id: 'pick', title: 'Pick a lane', view: options }],
    answers: [{ id: 'pick', action: options.id, values: { selected } }, { id: 'form', action: form.id, values: { fields: { note } } }],
  })
  assert.equal(settledViewValues(formReply.answer, form.id)?.fields?.note, note)
  assert.deepEqual(settledViewValues(optionsReply.answer, options.id)?.selected, selected)
  assert.equal(settledViewValues(optionsReply.answer, form.id), undefined)
})

test('a settled form leaves an unsubmitted field blank even when the blueprint has a default', () => {
  const view = { type: 'form', id: 'release', fields: [{ id: 'note', value: 'Draft release' }, { id: 'owner', value: 'Team' }] }
  const [reply] = settledViewReplies({
    views: [{ id: 'form', title: 'Release', view }],
    answers: [{ id: 'form', action: view.id, values: { fields: { owner: 'Release manager' } } }],
  })
  const fields = settledViewValues(reply.answer, view.id)?.fields
  assert.ok(fields)
  assert.deepEqual(view.fields.map(field => settledFormFieldValue(fields, field.id)), ['', 'Release manager'])
})

test('roomTitle localizes only the host-generated You prefix', () => {
  const room = { name: 'You, Coder, You, Writer' }
  setLang('zh')
  assert.equal(roomTitle(room), '你, Coder, You, Writer')
  assert.equal(roomTitle({ name: 'You', named: false }), '你')
  assert.equal(roomTitle({ ...room, named: true }), room.name)
  assert.equal(roomTitle({ name: 'You and Coder' }), 'You and Coder')

  setLang('en')
  assert.equal(roomTitle(room), room.name)
  setLang('system')
})

test('workPhrase and weekdayShort localize tool activity and schedule weekdays', () => {
  setLang('zh')
  assert.equal(workPhrase({ tool: 'run_shell_command', target: 'npm test' }), '运行命令 · npm test')
  assert.equal(weekdayShort(1), '一')
  assert.equal(weekdayShort(7), '日')

  setLang('en')
  assert.equal(workPhrase({ tool: 'run_shell_command', target: 'npm test' }), 'Running shell commands · npm test')
  assert.equal(weekdayShort(1), 'Mon')
  assert.equal(weekdayShort(7), 'Sun')
  setLang('system')
})

test('stripLongNote preserves leading indentation and relayReplyText decodes archived host relay items', () => {
  const raw = '[A long message: 24810 characters. The full text is attached in message.txt.]\n第一段正文'
  assert.equal(stripLongNote(raw), '第一段正文')
  const indented = '[A long message: 24810 characters. The full text is attached in message.txt.]\n    const x = 1'
  assert.equal(stripLongNote(indented), '    const x = 1')

  setLang('zh')
  assert.equal(roundEventText('Beacon', 'done'), 'Beacon 做完了')
  assert.equal(roundEventText('Beacon', 'stopped'), '你停下了 Beacon 的工作')
  // Archived group-chat parts in ds-bot/src/host/parts.js emit { kind: 'relay', reply: { kind, ... } }
  assert.equal(relayReplyText({ kind: 'failed', name: 'Beacon', text: '额度用尽' }), 'Beacon 无法回答：额度用尽')
  assert.equal(relayReplyText({ kind: 'admin-passed', name: 'Beacon' }), 'Beacon 没有回答，也没有给其他成员分配任务。用户可以用 @名字 指定由哪位成员回答。')
  assert.equal(relayReplyText({ kind: 'paused', idle: true, name: 'Beacon', names: ['Coder'], count: 6 }), 'Beacon、Coder 来回 6 次没有进展，先停下了。你发言后继续')
  assert.equal(cleanPreview('[Browser handoff] verification — 完成 GitHub 两步验证\nAnswer: done'), '需要验证 · 完成 GitHub 两步验证')
  assert.equal(cleanPreview('[Answer to question card] 从哪里开始?\nAnswer: 读 AGENTS.md'), '读 AGENTS.md')

  setLang('en')
  assert.equal(roundEventText('Beacon', 'admin-passed'), 'Beacon did not answer or delegate to anyone. The user can address a member with @Name.')
  setLang('system')
})

test('the web build hides what the endpoints refuse: computer-stop, secret answers, mail-send, learning-answer', async () => {
  const { canCallEndpoint } = await import('../../../ds-bot/src/shared/browser-endpoints.js')
  // Native answers everything; the browser only what the allowlist carries.
  assert.equal(canCallEndpoint('computer-stop', 'ios'), true)
  assert.equal(canCallEndpoint('computer-stop', 'web'), false)
  assert.equal(canCallEndpoint('secret-allow', 'web'), false)
  assert.equal(canCallEndpoint('secret-set', 'web'), false)
  assert.equal(canCallEndpoint('secret-cancel', 'web'), true)
  assert.equal(canCallEndpoint('mail-send-answer', 'web'), false)
  assert.equal(canCallEndpoint('learning-answer', 'web'), false)
  assert.equal(canCallEndpoint('computer-app-answer', 'web'), false)
  assert.equal(canCallEndpoint('computer-hold-answer', 'web'), false)
})

test('ComputerControl in the header clears stale errors, never double-fires, and hides Stop on the web', async () => {
  const fs = await import('node:fs')
  const shell = fs.readFileSync(new URL('../nav/ShellB.tsx', import.meta.url), 'utf8')
  // Mounted per host and bot: switching computers rebuilds the control instead of
  // dragging the old machine's error along.
  assert.match(shell, /<ComputerControl key=\{`\$\{computer\?\.hostDeviceId \?\? ''\}:\$\{bot\.id\}`\}/)
  // A state that goes idle clears busy, while app switches clear error without unlocking an in-flight stop.
  assert.match(shell, /setError\(''\)\s*\n\s*if \(!active\) \{\s*\n\s*busyRef\.current = false\s*\n\s*setBusy\(false\)/)
  // No double-fire and no write after unmount.
  assert.match(shell, /if \(busyRef\.current\) return/)
  assert.match(shell, /aliveRef\.current = false/)
  // The web build hides Stop where computer-stop cannot be called.
  assert.match(shell, /canCallEndpoint\('computer-stop', Platform\.OS\)/)
})

test('every secret card shows the name chip and fail-closed allow, in English and Chinese', async () => {
  const fs = await import('node:fs')
  const cards = fs.readFileSync(new URL('../screens/chat/pending-cards.tsx', import.meta.url), 'utf8')
  assert.match(cards, /trimmedName !== '' \? <DeepViewMetaChip label=\{trimmedName\}/)
  assert.match(cards, /disabled=\{busy \|\| trimmedName === ''\}/)
  assert.match(cards, /t\('Let \{bot\} use \{name\}\?'/)
  const i18n = fs.readFileSync(new URL('../ui/i18n.ts', import.meta.url), 'utf8')
  assert.match(i18n, /'Allow a secret': '允许使用密钥'/)
})
