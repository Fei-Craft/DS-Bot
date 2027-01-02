// Regression test for a send that passed the clearing check at entry and then
// waits through capability preparation: if a clear completes in that window, the
// prompt must never reach the retired part — the send fails with bot/busy at the
// last gate before it is queued.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseTeam, dmEvents, openHost } from './clear-bot-history-helpers.js'

test('a send in flight when the clear completes is refused instead of prompting the retired part', async (t) => {
  const h = openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
  })
  const { rt, ctx } = h
  await rt.load()
  const prompted = []
  ctx.sessionController.prompt = async request => { prompted.push(request.sessionId) }
  // The send passes the entry check, parks in capability preparation, and only
  // then the clear runs to completion.
  let parked
  const parkedPromise = new Promise(resolve => { parked = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const origCaps = rt.ensureCapabilities
  rt.ensureCapabilities = async (...args) => {
    parked()
    await gate
    return origCaps?.(...args)
  }
  const send = rt.sendUser({
    sessionId: 'b1',
    content: [{ type: 'text', text: 'a message written while the chat is cleared' }],
  })
  await parkedPromise
  await rt.clearBotHistory('b1')
  release()
  rt.ensureCapabilities = origCaps
  let refused
  try {
    await send
  } catch (error) {
    refused = error
  }
  assert.ok(refused, 'the send must not succeed against a cleared chat')
  assert.equal(refused.code, 'bot/busy')
  assert.deepEqual(prompted, [], 'the retired part never receives the prompt')
  assert.notEqual(rt.chatOf('b1'), 'dm-2', 'the clear committed while the send waited')
})

test('a send whose last recheck runs while the bot-level clear is starting is refused', async (t) => {
  const h = openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
  })
  const { rt, ctx } = h
  await rt.load()
  const prompted = []
  ctx.sessionController.prompt = async request => { prompted.push(request.sessionId) }
  // The send passes the entry check and parks just before the last recheck; the
  // clear then reaches its own first await, when the Bot is already marked
  // clearing but the sessions are not yet — the recheck must still refuse.
  let parked
  const parkedPromise = new Promise(resolve => { parked = resolve })
  let releaseSend
  const sendGate = new Promise(resolve => { releaseSend = resolve })
  const origDrain = rt.drainPendingNotes
  rt.drainPendingNotes = async (...args) => {
    parked()
    await sendGate
    return origDrain?.(...args)
  }
  const send = rt.sendUser({
    sessionId: 'b1',
    content: [{ type: 'text', text: 'a message racing the start of a clear' }],
  })
  await parkedPromise
  const origLoad = rt.load
  let clearReached
  const clearReachedPromise = new Promise(resolve => { clearReached = resolve })
  let releaseClear
  const clearGate = new Promise(resolve => { releaseClear = resolve })
  let armed = true
  rt.load = (...args) => {
    if (!armed) return origLoad.apply(rt, args)
    armed = false
    clearReached()
    return clearGate.then(() => origLoad.apply(rt, args))
  }
  const clearing = rt.clearBotHistory('b1').catch(error => error)
  await clearReachedPromise
  releaseSend()
  let refused
  try {
    await send
  } catch (error) {
    refused = error
  }
  assert.ok(refused, 'the send must be refused while the bot-level clear is in flight')
  assert.equal(refused.code, 'bot/busy')
  assert.deepEqual(prompted, [], 'the prompt never lands while the clear is starting')
  rt.load = origLoad
  releaseClear()
  const failure = await clearing
  if (failure instanceof Error) throw failure
  assert.notEqual(rt.chatOf('b1'), 'dm-2', 'the clear commits after the send is refused')
})
