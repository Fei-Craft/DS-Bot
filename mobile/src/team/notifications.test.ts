import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setLang } from '../ui/i18n.ts'
import {
  androidNotificationStatus,
  androidNotificationTag,
  buildOpenChatUrl,
  classifyNotice,
  effectiveNotifyPrefs,
  formatNoticeNotification,
  formatNoticePublicBody,
  iosNotificationId,
  iosNotificationStatus,
  isFinalResultOnlyDone,
  isFinalResultOnlyProgress,
  isSilentSystemNotification,
  parseOpenChatUrl,
  progressNotificationTag,
  readNotifyPrefsFromRecord,
  shouldPostSystemNotification,
  shouldShowInAppBanner,
} from './notifications.ts'

test('androidNotificationStatus reports runtime state on API 33+, system disabled below API 33, and avoids misreporting', () => {
  assert.equal(androidNotificationStatus(33, undefined), undefined)
  assert.equal(androidNotificationStatus(33, undefined, false), undefined)
  assert.equal(androidNotificationStatus(31, true), undefined)
  assert.equal(androidNotificationStatus(32, false), undefined)
  assert.equal(androidNotificationStatus(31, true, false), 'Off')
  assert.equal(androidNotificationStatus(31, true, true), 'Allowed')
  assert.equal(androidNotificationStatus(33, false), 'Allow')
  assert.equal(androidNotificationStatus(33, false, false), 'Allow')
  assert.equal(androidNotificationStatus(36, true, false), 'Off')
  assert.equal(androidNotificationStatus(36, true), 'Allowed')
})

test('classifyNotice routes urgent cards to needs_you channel and messages/groups to replies channel', () => {
  const approval = classifyNotice({ kind: 'approval', botId: 'b1', name: 'Chief', text: 'run_shell_command' }, 'h1')
  assert.deepEqual(approval, {
    channel: 'needs_you',
    category: 'needs_you',
    target: { kind: 'bot', id: 'b1' },
    chatKey: 'bot:b1',
    tag: 'h1:bot:b1',
  })

  const secret = classifyNotice({ kind: 'secret', botId: 'b1', name: 'Chief', text: 'GITHUB_TOKEN' }, 'h1')
  assert.equal(secret?.channel, 'needs_you')
  assert.equal(secret?.category, 'needs_you')

  const handoff = classifyNotice({ kind: 'handoff', botId: 'b1', name: 'Chief', text: 'Login' }, 'h1')
  assert.equal(handoff?.channel, 'needs_you')

  const groupMsg = classifyNotice({ kind: 'group', botId: 'b2', roomId: 'r1', title: 'Core', name: 'Coder', text: 'PR ready' }, 'h1')
  assert.deepEqual(groupMsg, {
    channel: 'replies',
    category: 'groups',
    target: { kind: 'room', id: 'r1' },
    chatKey: 'room:r1',
    tag: 'h1:room:r1',
  })

  assert.equal(classifyNotice({ kind: 'unknown', botId: 'b1' }), null)
  assert.equal(classifyNotice({ kind: 'message', botId: '' }), null)
})

test('shouldPostSystemNotification honors toggles and foreground suppression', () => {
  const defaults = readNotifyPrefsFromRecord({})
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.bgMode, 'periodic')

  const msg = { kind: 'message', botId: 'b1', name: 'Chief', text: 'Finished build' }
  assert.ok(shouldPostSystemNotification(msg, defaults, { appActive: false, activeChat: null, hostId: 'h1' }))
  assert.equal(shouldPostSystemNotification(msg, defaults, { appActive: true, activeChat: null, hostId: 'h1' }), null)

  const noReplies = readNotifyPrefsFromRecord({ notifyReplies: 'off' })
  assert.equal(shouldPostSystemNotification(msg, noReplies, { appActive: false, activeChat: null }), null)
  assert.ok(shouldPostSystemNotification({ kind: 'approval', botId: 'b1', text: 'rm' }, noReplies, { appActive: false, activeChat: null }))

  const disabled = readNotifyPrefsFromRecord({ notifyEnabled: 'off' })
  assert.equal(shouldPostSystemNotification({ kind: 'approval', botId: 'b1', text: 'rm' }, disabled, { appActive: false, activeChat: null }), null)
})

test('formatNoticeNotification respects message preview privacy, optional hostName, and localizes EN and ZH', () => {
  setLang('zh')
  assert.deepEqual(
    formatNoticeNotification({ kind: 'approval', name: 'Chief', text: 'write_file' }, { preview: true }),
    { title: 'Chief', body: '等待批准：write_file' },
  )
  assert.deepEqual(
    formatNoticeNotification({ kind: 'approval', name: 'Chief', text: 'write_file' }, { preview: false, hostName: 'Studio Mac' }),
    { title: 'Chief (Studio Mac)', body: '等待你的批准' },
  )
  assert.deepEqual(
    formatNoticeNotification({ kind: 'group', title: '研发群', name: 'Coder', text: '已修复' }, { preview: false }),
    { title: '研发群 · Coder', body: '有新的群消息' },
  )

  setLang('en')
  assert.deepEqual(
    formatNoticeNotification({ kind: 'secret', name: 'Chief', text: 'API_KEY' }, { preview: true }),
    { title: 'Chief', body: 'Asks for the secret API_KEY' },
  )
  assert.deepEqual(
    formatNoticeNotification({ kind: 'secret', need: 'replace', name: 'Chief', text: 'API_KEY' }, { preview: true }),
    { title: 'Chief', body: 'Asks to update the secret API_KEY' },
  )
  assert.deepEqual(
    formatNoticeNotification({ kind: 'secret', need: 'replace', name: 'Chief', text: 'API_KEY' }, { preview: false }),
    { title: 'Chief', body: 'Waiting for a secret' },
  )
  setLang('zh')
  assert.deepEqual(
    formatNoticeNotification({ kind: 'secret', need: 'replace', name: 'Chief', text: 'API_KEY' }, { preview: true }),
    { title: 'Chief', body: '请求更新密钥 API_KEY' },
  )
  assert.deepEqual(
    formatNoticeNotification({ kind: 'secret', need: 'replace', name: 'Chief', text: 'API_KEY' }, { preview: false }),
    { title: 'Chief', body: '等待填写密钥' },
  )
  setLang('en')
  assert.deepEqual(
    formatNoticeNotification({ kind: 'message', name: 'Chief', text: 'All green' }, { preview: false }),
    { title: 'Chief', body: 'New reply' },
  )
  setLang('system')
})

test('every kind the inbox announces goes to Needs you, and says nothing of its text without preview', () => {
  setLang('en')
  const defaults = readNotifyPrefsFromRecord({})
  for (const [kind, text, shown, hidden] of [
    ['mail', 'Weekly report', 'Wants to send “Weekly report”', 'Wants to send an email'],
    ['computer', 'Finder', 'Wants to use Finder', 'Needs your approval'],
    ['goal', 'Ship it', 'Waiting for you · Ship it', 'Waiting for you'],
    ['blocked', 'RATE_LIMIT', 'Needs a fix', 'Needs a fix'],
    ['paused', 'Which version?', 'Which version?', 'Paused'],
    ['alert', 'No progress for 20 minutes', 'No progress for 20 minutes', 'Waiting for you'],
  ]) {
    const notice = { kind, botId: 'b1', name: 'Chief', text }
    assert.equal(classifyNotice(notice)?.channel, 'needs_you', kind)
    assert.ok(shouldPostSystemNotification(notice, defaults, { appActive: false, activeChat: null }), kind)
    assert.equal(formatNoticeNotification(notice, { preview: true }).body, shown, kind)
    assert.equal(formatNoticeNotification(notice, { preview: false }).body, hidden, kind)
  }
  // A group's item opens the group.
  assert.deepEqual(classifyNotice({ kind: 'goal', botId: 'b1', roomId: 'r1', text: '' })?.target, { kind: 'room', id: 'r1' })
  setLang('system')
})

test('parseOpenChatUrl decodes bot, room, and needs notification tap links safely', () => {
  assert.deepEqual(parseOpenChatUrl('dsbot://open?kind=bot&id=b1&host=h1'), { kind: 'bot', id: 'b1', hostId: 'h1' })
  assert.deepEqual(parseOpenChatUrl('dsbot://open?kind=room&id=r9'), { kind: 'room', id: 'r9' })
  assert.deepEqual(parseOpenChatUrl('dsbot://open?kind=needs&host=h2'), { kind: 'needs', hostId: 'h2' })
  assert.equal(parseOpenChatUrl('dsbot://open?kind=bot'), null)
  assert.equal(parseOpenChatUrl('dsbot://pair?code=123'), null)
  assert.equal(parseOpenChatUrl('https://example.com'), null)
})

test('readNotifyPrefsFromRecord defaults liveActivity to true and honors explicit off', () => {
  assert.equal(readNotifyPrefsFromRecord({}).liveActivity, true)
  assert.equal(readNotifyPrefsFromRecord({ notifyLiveActivity: 'on' }).liveActivity, true)
  assert.equal(readNotifyPrefsFromRecord({ notifyLiveActivity: 'off' }).liveActivity, false)
})

test('iosNotificationStatus maps permission states cleanly', () => {
  assert.equal(iosNotificationStatus('granted'), 'Allowed')
  assert.equal(iosNotificationStatus('undetermined'), 'Allow')
  assert.equal(iosNotificationStatus('denied'), 'Off')
  assert.equal(iosNotificationStatus(null), undefined)
  assert.equal(iosNotificationStatus(undefined), undefined)
})

test('buildOpenChatUrl round-trips with parseOpenChatUrl and formatNoticePublicBody redacts text', () => {
  const botUrl = buildOpenChatUrl({ kind: 'bot', id: 'b1', hostId: 'h1' })
  assert.deepEqual(parseOpenChatUrl(botUrl), { kind: 'bot', id: 'b1', hostId: 'h1' })
  const roomUrl = buildOpenChatUrl({ kind: 'room', id: 'r2' })
  assert.deepEqual(parseOpenChatUrl(roomUrl), { kind: 'room', id: 'r2' })
  const needsUrl = buildOpenChatUrl({ kind: 'needs', hostId: 'h3' })
  assert.deepEqual(parseOpenChatUrl(needsUrl), { kind: 'needs', hostId: 'h3' })

  setLang('en')
  assert.equal(formatNoticePublicBody({ kind: 'secret', name: 'Chief', text: 'TOP_SECRET_KEY' }), 'Waiting for a secret')
  assert.equal(formatNoticePublicBody({ kind: 'message', name: 'Chief', text: 'Private reply body' }), 'New reply')
  assert.equal(formatNoticePublicBody({ kind: 'done', name: 'Chief', text: 'Private final answer' }), 'Finished')
  assert.equal(formatNoticePublicBody({ kind: 'chat-done', name: 'Chief', text: 'Private final answer' }), 'Finished')
  setLang('system')
})

test('finalResultOnly silences intermediate 1:1 messages, alerts on 1:1 done with preview, and deduplicates single-message turns', () => {
  const off = readNotifyPrefsFromRecord({})
  const on = readNotifyPrefsFromRecord({ notifyFinalResultOnly: 'on' })
  assert.equal(off.finalResultOnly, false)
  assert.equal(on.finalResultOnly, true)

  const dmMsg = { seq: 10, kind: 'message', botId: 'b1', name: 'Chief', text: 'Checking logs…' }
  const dmDone = { seq: 11, kind: 'chat-done', botId: 'b1', name: 'Chief', text: 'All tests passed.' }
  const legacyDone = { seq: 15, kind: 'done', botId: 'b1', name: 'Chief', text: 'Background job finished.' }
  const groupMsg = { seq: 12, kind: 'group', botId: 'b1', roomId: 'r1', title: 'Core', name: 'Chief', text: 'Merged' }
  const groupDone = { seq: 13, kind: 'done', botId: 'b1', roomId: 'r1', title: 'Core', name: 'Chief', text: '' }
  const approval = { seq: 14, kind: 'approval', botId: 'b1', name: 'Chief', text: 'run_shell' }

  // Default mode (finalResultOnly = false): 1:1 message alerts loudly, 1:1 chat-done is suppressed to avoid duplicate alerts,
  // while legacy `done` notices keep their original behavior across both 1:1 and group chats.
  const msgDefault = shouldPostSystemNotification(dmMsg, off, { appActive: false, activeChat: null, hostId: 'h1' })
  assert.ok(msgDefault)
  assert.equal(isSilentSystemNotification(dmMsg, off), false)
  assert.equal(shouldPostSystemNotification(dmDone, off, { appActive: false, activeChat: null, hostId: 'h1' }), null)
  assert.ok(shouldPostSystemNotification(legacyDone, off, { appActive: false, activeChat: null, hostId: 'h1' }))
  assert.ok(shouldPostSystemNotification(groupDone, off, { appActive: false, activeChat: null, hostId: 'h1' }))

  // Final-result-only mode: 1:1 message is delivered silently under a dedicated `:progress`
  // tag/id so a later turn's silent message can never overwrite an unread final `done` alert.
  const msgSilent = shouldPostSystemNotification(dmMsg, on, { appActive: false, activeChat: null, hostId: 'h1' })
  const doneAudible = shouldPostSystemNotification(dmDone, on, { appActive: false, activeChat: null, hostId: 'h1' })
  assert.ok(msgSilent)
  assert.ok(doneAudible)
  assert.equal(msgSilent.tag, doneAudible.tag)
  assert.equal(isSilentSystemNotification(dmMsg, on), true)
  assert.equal(isSilentSystemNotification(dmDone, on), false)
  assert.equal(isSilentSystemNotification(groupMsg, on), false)
  assert.equal(isSilentSystemNotification(approval, on), false)
  assert.equal(isFinalResultOnlyProgress(msgSilent, dmMsg, on), true)
  assert.equal(isFinalResultOnlyProgress(doneAudible, dmDone, on), false)
  assert.equal(isFinalResultOnlyDone(doneAudible, dmDone, on), true)
  assert.equal(isFinalResultOnlyDone(msgSilent, dmMsg, on), false)
  assert.equal(progressNotificationTag('h1:bot:b1'), 'h1:bot:b1:progress')
  assert.equal(androidNotificationTag(msgSilent, dmMsg, on), 'h1:bot:b1:progress')
  assert.equal(androidNotificationTag(doneAudible, dmDone, on), 'h1:bot:b1')
  assert.equal(androidNotificationTag(msgDefault, dmMsg, off), 'h1:bot:b1')
  assert.equal(iosNotificationId(msgSilent, dmMsg, on), 'h1:bot:b1:progress')
  assert.equal(iosNotificationId(doneAudible, dmDone, on), 'h1:bot:b1:11')
  assert.equal(iosNotificationId(msgDefault, dmMsg, off), 'h1:bot:b1:10')

  // In-app banners mirror deduplication so single-message turns never flash twice on chat-done hosts.
  assert.equal(shouldShowInAppBanner(dmMsg, off, true), true)
  assert.equal(shouldShowInAppBanner(dmDone, off, true), false)
  assert.equal(shouldShowInAppBanner(dmMsg, on, true), false)
  assert.equal(shouldShowInAppBanner(dmDone, on, true), true)
  assert.equal(shouldShowInAppBanner(groupMsg, on, true), true)
  assert.equal(shouldShowInAppBanner(groupDone, off, true), true)
  assert.equal(shouldShowInAppBanner(approval, on, true), true)

  // Older hosts without chat-done AND hosts with unknown capability fail closed to audible replies and normal banners.
  for (const cap of [false, undefined] as const) {
    const fallbackPrefs = effectiveNotifyPrefs(on, cap)
    assert.equal(fallbackPrefs.finalResultOnly, false)
    assert.equal(isSilentSystemNotification(dmMsg, fallbackPrefs), false)
    assert.equal(shouldShowInAppBanner(dmMsg, on, cap), true)
    assert.equal(shouldShowInAppBanner(dmDone, on, cap), false)
  }
  assert.equal(effectiveNotifyPrefs(on, true).finalResultOnly, true)

  // When parent Notifications or Replies switches hide Final result only in Settings,
  // the hidden preference must not alter foreground in-app banners or effective prefs.
  const repliesOff = readNotifyPrefsFromRecord({ notifyFinalResultOnly: 'on', notifyReplies: 'off' })
  assert.equal(effectiveNotifyPrefs(repliesOff, true).finalResultOnly, false)
  assert.equal(shouldShowInAppBanner(dmMsg, repliesOff, true), true)
  assert.equal(shouldShowInAppBanner(dmDone, repliesOff, true), false)

  const notificationsOff = readNotifyPrefsFromRecord({ notifyFinalResultOnly: 'on', notifyEnabled: 'off' })
  assert.equal(effectiveNotifyPrefs(notificationsOff, true).finalResultOnly, false)
  assert.equal(shouldShowInAppBanner(dmMsg, notificationsOff, true), true)
  assert.equal(shouldShowInAppBanner(dmDone, notificationsOff, true), false)

  // Done notice carries final reply text when preview is enabled, falling back to Finished when empty or hidden.
  setLang('en')
  assert.deepEqual(formatNoticeNotification(dmDone, { preview: true }), { title: 'Chief', body: 'All tests passed.' })
  assert.deepEqual(formatNoticeNotification(dmDone, { preview: false }), { title: 'Chief', body: 'Finished' })
  assert.deepEqual(formatNoticeNotification(groupDone, { preview: true }), { title: 'Core · Chief', body: 'Finished' })
  setLang('system')
})
