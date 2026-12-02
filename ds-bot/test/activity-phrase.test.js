import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACTIVITY_KEYS, activityKeyOfTool, activityKeyOfWork, thinkingSummary } from '../src/shared/activity.js'
import { activityText, chipsOf, visibleChips } from '../src/client/activity-phrase.js'
import { ZH } from '../src/client/locales/zh.js'

test('running tools map to the activity keys the bar shows', () => {
  const cases = [
    ['bash', 'shell'],
    ['shell', 'shell'],
    ['web_search', 'search'],
    ['web_fetch', 'web'],
    ['read', 'read'],
    ['read_file', 'read'],
    ['grep', 'files'],
    ['glob', 'files'],
    ['edit', 'edit'],
    ['write', 'edit'],
    ['cua', 'computer'],
    ['computer_click', 'computer'],
    ['group_relay', 'group'],
    ['delegate_work', 'delegate'],
    ['message_bot', 'delegate'],
    ['bot_remember', 'memory'],
  ]
  for (const [tool, key] of cases) assert.equal(activityKeyOfTool(tool), key, tool)
  assert.equal(activityKeyOfTool(''), 'thinking')
  assert.equal(activityKeyOfTool('some_unknown_tool'), 'working')
  assert.equal(activityKeyOfWork({ switching: true, folder: true }), 'switch-folder')
  assert.equal(activityKeyOfWork({ switching: true }), 'switch-part')
  assert.equal(activityKeyOfWork({ tool: 'bash' }), 'shell')
  assert.equal(activityKeyOfWork({}), 'thinking')
})

test('every activity key has copy, and Chinese covers every English phrase', () => {
  for (const key of ACTIVITY_KEYS) {
    const english = activityText(key, text => text)
    assert.notEqual(english, '', key)
    assert.equal(typeof ZH[english], 'string', `${key}: ${english}`)
    assert.notEqual(ZH[english], '', key)
  }
  assert.equal(activityText('not-a-key', text => text), '')
})

test('the first line of reasoning becomes a 40 code point summary', () => {
  assert.equal(thinkingSummary(''), '')
  assert.equal(thinkingSummary('\n\n  '), '')
  assert.equal(thinkingSummary(' 先看仓库结构\n再动手 '), '先看仓库结构')
  assert.equal(thinkingSummary('短句'), '短句')
  const long = '看'.repeat(60)
  const clipped = thinkingSummary(long, 40)
  assert.equal(Array.from(clipped).length, 40)
  assert.equal(clipped.endsWith('…'), true)
  assert.equal(clipped.includes('\uFFFD'), false)
  // Cut between code points, never inside a surrogate pair.
  const emoji = '👩‍💻'.repeat(30)
  const cut = thinkingSummary(emoji, 40)
  assert.equal(cut.includes('\uFFFD'), false)
  assert.equal(Array.from(cut).length <= 40, true)
})

test('more than three members fold to two chips and a count', () => {
  const chips = ['a', 'b', 'c', 'd'].map(id => ({ id }))
  assert.deepEqual(visibleChips(chips.slice(0, 2)), { shown: chips.slice(0, 2), hidden: 0 })
  assert.deepEqual(visibleChips(chips.slice(0, 3)), { shown: chips.slice(0, 3), hidden: 0 })
  assert.deepEqual(visibleChips(chips), { shown: chips.slice(0, 2), hidden: 2 })
  assert.deepEqual(visibleChips(chips, true), { shown: chips, hidden: 0 })
  assert.deepEqual(visibleChips(undefined), { shown: [], hidden: 0 })
})

test('chips follow the speaking list, keep one entry per member, and sort by start', () => {
  const roster = { byId: { a: { id: 'a', name: 'A', color: 'red' } } }
  const entries = [
    { speaking: ['b', 'a'], speakingInfo: { b: { activity: 'shell', thinking: 'x', since: 200 }, a: { activity: 'read', thinking: '', since: 100 } } },
    { speaking: ['b'], speakingInfo: { b: { activity: 'search', thinking: 'y', since: 300 } } },
  ]
  const chips = chipsOf(entries, roster)
  assert.deepEqual(chips.map(chip => chip.botId), ['a', 'b'])
  assert.equal(chips[0].bot.name, 'A')
  assert.equal(chips[1].bot.name, 'b')
  assert.equal(chips[1].activity, 'shell')
  assert.equal(chips[1].thinking, 'x')
  assert.deepEqual(chipsOf(undefined, roster), [])
})
