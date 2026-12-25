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
  keepDrafts,
  subscribeChatDrafts,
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
  assert.match(read('./view.tsx'), /viewDraftKey\(sessionId, \{ id \}, draftId\)/)
})
