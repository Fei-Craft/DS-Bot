import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  CARD_DRAFTS_KEPT,
  chatDraftsVersion,
  clearAllChatDrafts,
  clearDrafts,
  clearHostDrafts,
  draftsForChat,
  hasChatDrafts,
  hostIdOfChatKey,
  inboxRowDraftKey,
  keepDrafts,
  keepHostDrafts,
  migrateDraftPrefix,
  retainChatDrafts,
  subscribeChatDrafts,
  subscribeDraftEntry,
  viewDraftIdentity,
  viewDraftKey,
} from './draft-state.ts'

const store = () => new Map<string, unknown>([
  ['view:s:1/form', { name: 'x' }],
  ['view:s:2/form', { name: 'y' }],
  ['question:s:1/custom', 'c'],
])

test('answering a card drops only its own drafts', () => {
  const drafts = store()
  clearDrafts(drafts, 'view:s:1')
  assert.deepEqual([...drafts.keys()], ['view:s:2/form', 'question:s:1/custom'])
  clearDrafts(drafts, undefined)
  assert.equal(drafts.size, 2)
})

test('a request that stops waiting takes its typed input with it', () => {
  const drafts = store()
  keepDrafts(drafts, 'view:', ['view:s:2'])
  assert.deepEqual([...drafts.keys()], ['view:s:2/form', 'question:s:1/custom'])
  keepDrafts(drafts, 'view:', [''])
  assert.deepEqual([...drafts.keys()], ['question:s:1/custom'])
})

test('secret plaintext never enters the draft store', () => {
  const cards = readFileSync(new URL('./pending-cards.tsx', import.meta.url), 'utf8')
  const body = cards.slice(cards.indexOf('export function SecretBody'), cards.indexOf('export function secretTitle'))
  assert.doesNotMatch(body, /usePersistentState/)
  assert.doesNotMatch(body, /clearDrafts|keepDrafts|useDrafts/)
  assert.match(body, /useSensitiveWipe/)
  // The question body is the non-sensitive counterpart: its drafts are keyed per
  // session and question so group cards never share input.
  const question = cards.slice(cards.indexOf('export function QuestionBody'), cards.indexOf('export function SecretBody'))
  assert.match(question, /usePersistentState/)
  assert.match(question, /`question:\$\{sessionId\}:\$\{question.id\}`/)
})

test('per-chat card drafts persist across chat switches and stay isolated per chatKey', () => {
  clearAllChatDrafts()
  const chatA = 'host-a:bot:chief'
  const chatB = 'host-a:bot:coder'

  const draftsA = draftsForChat(chatA)
  draftsA.set('question:s1:q1/picked', new Set(['Option A']))
  draftsA.set('view:s1:v1/form', { title: 'Draft' })

  const draftsB = draftsForChat(chatB)
  assert.equal(draftsB.size, 0)
  draftsB.set('question:s2:q2/custom', 'Other chat')

  // Returning to chat A reuses the same map with all unfinished card inputs intact.
  const restoredA = draftsForChat(chatA)
  assert.equal(restoredA, draftsA)
  assert.deepEqual(restoredA.get('view:s1:v1/form'), { title: 'Draft' })
  assert.equal(draftsForChat(chatB).get('question:s2:q2/custom'), 'Other chat')
  clearAllChatDrafts()
})

test('card drafts enforce LRU eviction at CARD_DRAFTS_KEPT', () => {
  clearAllChatDrafts()
  assert.equal(CARD_DRAFTS_KEPT, 16)

  for (let i = 0; i < CARD_DRAFTS_KEPT; i += 1) {
    draftsForChat(`host-a:bot:b${i}`).set(`question:s:q${i}/custom`, `v${i}`)
  }
  // Touch b0 so b1 becomes the least recently used entry.
  assert.equal(draftsForChat('host-a:bot:b0').get('question:s:q0/custom'), 'v0')

  // Opening a 17th chat evicts b1 while keeping b0 and b2..b15.
  draftsForChat('host-a:bot:b16').set('question:s:q16/custom', 'v16')
  assert.equal(hasChatDrafts('host-a:bot:b1'), false)
  assert.equal(hasChatDrafts('host-a:bot:b0'), true)
  assert.equal(hasChatDrafts('host-a:bot:b2'), true)
  assert.equal(hasChatDrafts('host-a:bot:b16'), true)
  clearAllChatDrafts()
})

test('host switch clears only that host card drafts and sign-out clears all', () => {
  clearAllChatDrafts()
  assert.equal(hostIdOfChatKey('host-a:bot:chief'), 'host-a')
  assert.equal(hostIdOfChatKey('host-a:room:r1'), 'host-a')
  assert.equal(hostIdOfChatKey('host:with:colon:agent:a1'), 'host:with:colon')

  const a1 = draftsForChat('host-a:bot:chief')
  const a2 = draftsForChat('host-a:room:design')
  const b1 = draftsForChat('host-b:bot:chief')
  a1.set('question:s1:q1/custom', 'host a bot')
  a2.set('view:r1:v1/form', { note: 'host a room' })
  b1.set('question:s2:q2/custom', 'host b bot')

  clearHostDrafts('host-a')
  assert.equal(hasChatDrafts('host-a:bot:chief'), false)
  assert.equal(hasChatDrafts('host-a:room:design'), false)
  assert.equal(a1.size, 0)
  assert.equal(a2.size, 0)
  assert.equal(hasChatDrafts('host-b:bot:chief'), true)
  assert.equal(b1.get('question:s2:q2/custom'), 'host b bot')

  clearAllChatDrafts()
  assert.equal(hasChatDrafts('host-b:bot:chief'), false)
  assert.equal(b1.size, 0)
})

test('unified view identity retains keyless pending views across live updates and prunes when settled', () => {
  assert.equal(viewDraftIdentity({ id: 'v-1', callId: 'c-1' }, 'row-1'), 'v-1')
  assert.equal(viewDraftIdentity({ callId: 'c-1' }, 'row-1'), 'c-1')
  assert.equal(viewDraftIdentity({}, 'row-1'), 'row-1')
  assert.equal(viewDraftIdentity({}, undefined), undefined)

  const drafts = new Map<string, unknown>()
  const callIdKey = viewDraftKey('s1', { callId: 'c-1' }, 'row-1')!
  const rowOnlyKey = viewDraftKey('s1', {}, 'row-2')!
  const idKey = viewDraftKey('s1', { id: 'v-3', callId: 'c-3' }, 'row-3')!
  drafts.set(`${callIdKey}/form`, { name: 'callId draft' })
  drafts.set(`${rowOnlyKey}/custom`, 'rowKey draft')
  drafts.set(`${idKey}/picked`, new Set(['Yes']))

  // Another view arrives or settles: keyless views still waiting keep their drafts.
  keepDrafts(drafts, 'view:', [callIdKey, rowOnlyKey])
  assert.equal(drafts.has(`${callIdKey}/form`), true)
  assert.equal(drafts.has(`${rowOnlyKey}/custom`), true)
  assert.equal(drafts.has(`${idKey}/picked`), false)

  // Once the keyless view itself settles, its draft is pruned.
  keepDrafts(drafts, 'view:', [callIdKey])
  assert.equal(drafts.has(`${callIdKey}/form`), true)
  assert.equal(drafts.has(`${rowOnlyKey}/custom`), false)
})

test('clearHostDrafts and clearAllChatDrafts notify subscribers and replace chat draft maps', () => {
  clearAllChatDrafts()
  let notifications = 0
  const unsub = subscribeChatDrafts(() => { notifications += 1 })
  try {
    const v0 = chatDraftsVersion()
    const d1 = draftsForChat('host-a:bot:1')
    d1.set('question:s1:q1', { text: 'hello' })

    clearHostDrafts('host-a')
    assert.equal(notifications, 1)
    assert.equal(chatDraftsVersion(), v0 + 1)
    const d1After = draftsForChat('host-a:bot:1')
    assert.notEqual(d1After, d1, 'cleared chat gets a fresh Map instance so mounted cards reset')
    assert.equal(d1After.size, 0)

    d1After.set('view:s1:tail/field', 'abc')
    clearAllChatDrafts()
    assert.equal(notifications, 2)
    assert.equal(chatDraftsVersion(), v0 + 2)
    assert.equal(draftsForChat('host-a:bot:1').size, 0)
  } finally {
    unsub()
    clearAllChatDrafts()
  }
})

test('ChatView uses external per-chat drafts, keeps secrets local, and unifies view identity', () => {
  const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')
  const chat = read('../Chat.tsx')
  assert.match(chat, /<Item rowKey=\{row\.rawKey\}/)
  assert.match(chat, /useChatDrafts\(chatKey\)/)
  assert.match(chat, /useMemo\(createSensitiveWipeRegistry, \[chatKey\]\)/)
  assert.match(chat, /viewDraftKey\(/)
  assert.match(read('./items.tsx'), /viewDraftIdentity\(pendingView\.view, rowKey\)/)
  assert.match(read('./items.tsx'), /draftId=\{rowKey\}/)
  assert.match(read('./pending-cards.tsx'), /viewDraftIdentity\(spec\.view, 'tail'\)/)
  assert.match(read('../NeedsYou.tsx'), /viewDraftIdentity\(view, 'tail'\)/)
  assert.match(read('../NeedsYou.tsx'), /inboxRowDraftKey\(hostId, row, bot\?\.sessionId, target\)/)
  assert.match(read('../NeedsYou.tsx'), /keepHostDrafts\(hostId, 'question:'/)
  assert.match(read('./view.tsx'), /viewDraftKey\(sessionId, \{ id \}, draftId, \{ displayOnly \}\)/)
})

test('inbox background task cards use isolated :inbox: maps so ChatView keepDrafts cannot evict them', () => {
  clearAllChatDrafts()
  const hostId = 'host-a'
  const botTarget = { kind: 'bot' as const, id: 'botA' }
  const roomTarget = { kind: 'room' as const, id: 'room1' }

  // Background task question/view (sessionId differs from bot main session) gets isolated :inbox: key.
  const taskQuestionKey = inboxRowDraftKey(
    hostId,
    { kind: 'question', botId: 'botA', sessionId: 'task-s1' },
    'main-s1',
    botTarget,
  )
  assert.equal(taskQuestionKey, 'host-a:inbox:task-s1')
  assert.equal(hostIdOfChatKey(taskQuestionKey!), 'host-a')

  const taskViewKey = inboxRowDraftKey(
    hostId,
    { kind: 'view', botId: 'botA', sessionId: 'task-s2' },
    'main-s1',
    botTarget,
  )
  assert.equal(taskViewKey, 'host-a:inbox:task-s2')

  // Main-session bot card and room card still share their chat's Map.
  assert.equal(
    inboxRowDraftKey(hostId, { kind: 'question', botId: 'botA', sessionId: 'main-s1' }, 'main-s1', botTarget),
    'host-a:bot:botA',
  )
  assert.equal(
    inboxRowDraftKey(hostId, { kind: 'question', botId: 'botA', roomId: 'room1', sessionId: 'room-s1' }, 'main-s1', roomTarget),
    'host-a:room:room1',
  )

  // Write drafts into both main chat Map and background task Map.
  const mainDrafts = draftsForChat('host-a:bot:botA')
  mainDrafts.set('question:main-s1:q-main/custom', 'main answer')
  mainDrafts.set('view:main-s1:inline-row-1/form', { note: 'inline draft' })

  const taskDrafts = draftsForChat(taskQuestionKey!)
  taskDrafts.set('question:task-s1:q-task/custom', 'task answer')
  const taskViewDrafts = draftsForChat(taskViewKey!)
  taskViewDrafts.set('view:task-s2:tail/form', { step: 2 })

  // ChatView running keepDrafts on the bot's main Map only affects mainDrafts, not taskDrafts.
  keepDrafts(mainDrafts, 'question:', [])
  assert.equal(mainDrafts.has('question:main-s1:q-main/custom'), false)
  assert.equal(taskDrafts.get('question:task-s1:q-task/custom'), 'task answer')

  // NeedsYou keepHostDrafts prunes settled questions across host maps and settled views in :inbox: maps
  // without clobbering ChatView's inline views in :bot: maps.
  keepHostDrafts(hostId, 'question:', ['question:task-s1:q-task'])
  assert.equal(taskDrafts.get('question:task-s1:q-task/custom'), 'task answer')
  keepHostDrafts(hostId, 'question:', [])
  assert.equal(taskDrafts.has('question:task-s1:q-task/custom'), false)

  keepHostDrafts(hostId, 'view:', [], { inboxOnly: true })
  assert.equal(taskViewDrafts.has('view:task-s2:tail/form'), false)
  assert.deepEqual(mainDrafts.get('view:main-s1:inline-row-1/form'), { note: 'inline draft' })

  // Host switch clears isolated :inbox: maps as well.
  clearHostDrafts(hostId)
  assert.equal(hasChatDrafts(taskQuestionKey!), false)
  assert.equal(hasChatDrafts(taskViewKey!), false)
})

test('retainChatDrafts prevents LRU eviction of mounted draft maps and trims once unmounted', () => {
  clearAllChatDrafts()
  const activeKey = 'host-a:bot:active'
  const activeMap = draftsForChat(activeKey)
  activeMap.set('question:s1:q1/custom', 'typing in ChatView')
  const releaseActive = retainChatDrafts(activeKey)

  try {
    // Opening more than CARD_DRAFTS_KEPT other maps (e.g. >16 Inbox rows over mounted ChatView)
    // must never evict the retained active chat map.
    for (let i = 0; i < CARD_DRAFTS_KEPT + 4; i += 1) {
      draftsForChat(`host-a:inbox:task-${i}`).set(`question:t${i}:q/custom`, `row-${i}`)
    }
    assert.equal(hasChatDrafts(activeKey), true)
    assert.equal(draftsForChat(activeKey), activeMap)
    assert.equal(activeMap.get('question:s1:q1/custom'), 'typing in ChatView')
  } finally {
    releaseActive()
  }

  // After unmounting, activeKey was refreshed as MRU and inactive entries are trimmed to CARD_DRAFTS_KEPT.
  assert.equal(hasChatDrafts(activeKey), true)
  clearAllChatDrafts()
})

test('retainChatDrafts re-attaches a Map evicted between render and effect commit, or notifies if replaced', () => {
  clearAllChatDrafts()
  const key = 'host-a:bot:render-gap'
  const renderedMap = draftsForChat(key)
  renderedMap.set('question:s1:q1/custom', 'before-effect')

  // Simulate >CARD_DRAFTS_KEPT other chats evicting `key` before its passive effect runs.
  for (let i = 0; i < CARD_DRAFTS_KEPT + 2; i += 1) {
    draftsForChat(`host-a:bot:other-${i}`)
  }
  assert.equal(hasChatDrafts(key), false)

  // When passive effect commits, retainChatDrafts(key, renderedMap) re-attaches renderedMap.
  const release = retainChatDrafts(key, renderedMap)
  try {
    assert.equal(hasChatDrafts(key), true)
    assert.equal(draftsForChat(key), renderedMap)
    assert.equal(renderedMap.get('question:s1:q1/custom'), 'before-effect')
  } finally {
    release()
  }

  clearAllChatDrafts()
})

test('subscribeDraftEntry notifies listeners when clearDrafts or keepDrafts removes keys and usePersistentState wires shared Map sync', () => {
  const drafts = new Map<string, unknown>([
    ['question:s1:q1/custom', 'initial'],
    ['view:s1:v1/form', { step: 1 }],
  ])
  let qNotifies = 0
  let vNotifies = 0
  const unsubQ = subscribeDraftEntry(drafts, 'question:s1:q1/custom', () => { qNotifies += 1 })
  const unsubV = subscribeDraftEntry(drafts, 'view:s1:v1/form', () => { vNotifies += 1 })
  try {
    clearDrafts(drafts, 'question:s1:q1')
    assert.equal(qNotifies, 1, 'clearDrafts must notify listeners for deleted keys')
    assert.equal(vNotifies, 0, 'clearDrafts must not notify untouched keys')

    keepDrafts(drafts, 'view:', [])
    assert.equal(vNotifies, 1, 'keepDrafts must notify listeners for pruned keys')
  } finally {
    unsubQ()
    unsubV()
  }

  // After unsubscribing, further deletes must not fire stale listeners.
  drafts.set('question:s1:q1/custom', 'again')
  clearDrafts(drafts, 'question:s1:q1')
  assert.equal(qNotifies, 1)

  const src = readFileSync(new URL('./draft-state.ts', import.meta.url), 'utf8')
  assert.match(src, /return subscribeDraftEntry\(drafts, key, \(\) => \{/)
  assert.match(src, /drafts\.set\(key, resolved\)[\s\S]*?notifyDraftEntry\(drafts, key\)/)
})

test('display-only view drafts use display-view: prefix so keepDrafts(view:) and team polls never reset them', () => {
  const displayKey = viewDraftKey('s1', {}, 'row-display-1', { displayOnly: true })
  const pendingKey = viewDraftKey('s1', { id: 'v-pending-1' }, 'row-pending-1')
  assert.equal(displayKey, 'display-view:s1:row-display-1')
  assert.equal(pendingKey, 'view:s1:v-pending-1')

  const drafts = new Map<string, unknown>([
    [displayKey!, new Map([['slider', 42]])],
    [`${displayKey!}/form`, { note: 'keep me' }],
    [pendingKey!, new Map([['choice', 'a']])],
  ])
  let displayNotifies = 0
  let pendingNotifies = 0
  const unsubDisplay = subscribeDraftEntry(drafts, displayKey!, () => { displayNotifies += 1 })
  const unsubPending = subscribeDraftEntry(drafts, pendingKey!, () => { pendingNotifies += 1 })
  try {
    keepDrafts(drafts, 'view:', [])
    assert.equal(drafts.has(displayKey!), true, 'keepDrafts(view:) must preserve display-only view state')
    assert.equal(drafts.has(`${displayKey!}/form`), true, 'keepDrafts(view:) must preserve display-only child state')
    assert.equal(displayNotifies, 0, 'display-only view subscribers must not be notified by pending view pruning')
    assert.equal(drafts.has(pendingKey!), false, 'settled pending view must still be pruned')
    assert.equal(pendingNotifies, 1)
  } finally {
    unsubDisplay()
    unsubPending()
  }

  const chatSrc = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  const needsYouSrc = readFileSync(new URL('../NeedsYou.tsx', import.meta.url), 'utf8')
  assert.match(chatSrc, /const teamReady = team !== null[\s\S]*?\[teamReady, archived, pageReady, hasKeylessWaitingView, drafts, questionsSig, viewsSig\]/)
  assert.match(needsYouSrc, /const teamReady = team !== null[\s\S]*?\[teamReady, hostId, drafts, questionDraftSig, viewDraftSig\]/)
})

test('keepHostDrafts with inboxOnly + includeTailFallback prunes settled :tail fallback drafts in bot maps without touching inline rowKey drafts', () => {
  clearAllChatDrafts()
  const botDrafts = draftsForChat('host-tail:bot:chief')
  const inboxDrafts = draftsForChat('host-tail:inbox:s-bg')
  const otherHostDrafts = draftsForChat('host-other:bot:chief')

  botDrafts.set('view:s-main:tail', new Map([['choice', 'stale-tail']]))
  botDrafts.set('view:s-main:tail/custom', 'stale-tail-custom')
  botDrafts.set('view:s-main:row-inline-1', new Map([['choice', 'keep-inline']]))
  botDrafts.set('display-view:s-main:row-display-1', new Map([['slider', 7]]))
  inboxDrafts.set('view:s-bg:v-settled', new Map([['choice', 'gone']]))
  otherHostDrafts.set('view:s-main:tail', new Map([['choice', 'other-host']]))

  keepHostDrafts('host-tail', 'view:', [], { inboxOnly: true, includeTailFallback: true })

  assert.equal(botDrafts.has('view:s-main:tail'), false, 'settled :tail fallback draft in bot map must be pruned')
  assert.equal(botDrafts.has('view:s-main:tail/custom'), false, 'settled :tail subkey in bot map must be pruned')
  assert.equal(botDrafts.has('view:s-main:row-inline-1'), true, 'inline rowKey view draft in bot map must be preserved')
  assert.equal(botDrafts.has('display-view:s-main:row-display-1'), true, 'display-only view draft must be preserved')
  assert.equal(inboxDrafts.has('view:s-bg:v-settled'), false, 'settled inbox view draft must be pruned')
  assert.equal(otherHostDrafts.has('view:s-main:tail'), true, 'other host :tail draft must be untouched')

  const viewSrc = readFileSync(new URL('./view.tsx', import.meta.url), 'utf8')
  assert.match(viewSrc, /localExpectedRef[\s\S]*?Object\.is\(current, localExpectedRef\.current\)[\s\S]*?setCustomDraft\(initialChoiceCustomDraft\(current, declaredValues, multi\)\)/)

  clearAllChatDrafts()
})

test('migrateDraftPrefix preserves keyless pending view drafts when upgrading from :tail to inline :rowKey', () => {
  const drafts = new Map<string, unknown>([
    ['view:s1:tail', new Map([['choice', 'opt-a']])],
    ['view:s1:tail/form', { note: 'typed before inline row arrived' }],
    ['view:s2:tail', new Map([['choice', 'other-session']])],
  ])
  let migratedRootNotifies = 0
  let migratedFormNotifies = 0
  const unsubRoot = subscribeDraftEntry(drafts, 'view:s1:row-42', () => { migratedRootNotifies += 1 })
  const unsubForm = subscribeDraftEntry(drafts, 'view:s1:row-42/form', () => { migratedFormNotifies += 1 })
  try {
    migrateDraftPrefix(drafts, 'view:s1:tail', 'view:s1:row-42')
    keepDrafts(drafts, 'view:', ['view:s1:row-42', 'view:s2:tail'])

    assert.equal(drafts.has('view:s1:tail'), false, 'old :tail root key must be removed')
    assert.equal(drafts.has('view:s1:tail/form'), false, 'old :tail subkey must be removed')
    assert.deepEqual(drafts.get('view:s1:row-42'), new Map([['choice', 'opt-a']]))
    assert.deepEqual(drafts.get('view:s1:row-42/form'), { note: 'typed before inline row arrived' })
    assert.equal(migratedRootNotifies, 1, 'destination root subscriber must be notified on migration')
    assert.equal(migratedFormNotifies, 1, 'destination form subscriber must be notified on migration')
    assert.equal(drafts.has('view:s2:tail'), true, 'unrelated session :tail draft must remain untouched')
  } finally {
    unsubRoot()
    unsubForm()
  }

  // Must not overwrite an already-populated destination draft.
  drafts.set('view:s1:tail', new Map([['choice', 'stale']]))
  migrateDraftPrefix(drafts, 'view:s1:tail', 'view:s1:row-42')
  assert.deepEqual(drafts.get('view:s1:row-42'), new Map([['choice', 'opt-a']]))
  assert.equal(drafts.has('view:s1:tail'), false)

  const chatSrc = readFileSync(new URL('../Chat.tsx', import.meta.url), 'utf8')
  assert.match(chatSrc, /for \(const \{ from, to \} of keylessInlineMigrations\) \{\s*migrateDraftPrefix\(drafts, from, to\)\s*\}\s*if \(pageReady \|\| !hasKeylessWaitingView\) \{\s*keepDrafts\(drafts, 'view:', waitingViewKeys\)\s*\}/)
})

