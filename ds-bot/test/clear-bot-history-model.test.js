// Regression tests for the clear's model route: a model or effort changed while
// the fresh part's route was selected — or a failed selection — must not leave
// the new chat on the old route silently; it registers a session model retry
// like a part switch does.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseTeam, dmEvents, openHost } from './clear-bot-history-helpers.js'

function openClearingHost(t, options = {}) {
  return openHost(t, {
    team: baseTeam(),
    events: { 'dm-1': dmEvents('dm1', 100), 'dm-2': dmEvents('dm2', 200), 'dm-b2': dmEvents('b2', 300) },
    ...options,
  })
}

test('a model changed during the clear is re-applied to the fresh part', async (t) => {
  const h = openClearingHost(t)
  const { rt } = h
  await rt.load()
  const notes = []
  const retries = []
  const origNote = rt.noteSessionModelRetry
  const origRetry = rt.retryModel
  rt.noteSessionModelRetry = (...args) => { notes.push(args); return origNote?.(...args) }
  rt.retryModel = async (...args) => { retries.push(args); return origRetry?.(...args) }
  const origPermission = rt.applyPermission
  rt.applyPermission = async (...args) => {
    // An update-bot lands while the fresh part waits for its permission step.
    rt.state.bots.b1.model = 'deepseek/other-model'
    return origPermission?.(...args)
  }
  const reply = await rt.clearBotHistory('b1')
  rt.applyPermission = origPermission
  rt.noteSessionModelRetry = origNote
  rt.retryModel = origRetry
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  const freshId = reply.sessionId
  assert.ok(notes.some(([botId, sessionId, force]) => botId === 'b1' && sessionId === freshId && force === true), `the fresh part is registered for a model retry: ${JSON.stringify(notes)}`)
  assert.ok(retries.some(([botId, sessionId]) => botId === 'b1' && sessionId === freshId), `the model retry runs for the fresh part: ${JSON.stringify(retries)}`)
})

test('a failed route selection still registers a retry without forcing one', async (t) => {
  const h = openClearingHost(t)
  const { rt } = h
  await rt.load()
  const origFreshRoute = rt.freshRoute
  rt.freshRoute = async (...args) => ({ ref: 'deepseek/deepseek-chat' })
  const origSelect = rt.selectSessionModel
  rt.selectSessionModel = async () => { throw new Error('no route served') }
  const notes = []
  const retries = []
  const origNote = rt.noteSessionModelRetry
  const origRetry = rt.retryModel
  rt.noteSessionModelRetry = (...args) => { notes.push(args); return origNote?.(...args) }
  rt.retryModel = async (...args) => { retries.push(args); return origRetry?.(...args) }
  const reply = await rt.clearBotHistory('b1')
  rt.freshRoute = origFreshRoute
  rt.selectSessionModel = origSelect
  rt.noteSessionModelRetry = origNote
  rt.retryModel = origRetry
  assert.ok(reply.sessionId !== undefined, JSON.stringify(reply))
  assert.ok(notes.length > 0, 'the failed selection registers a model retry')
  assert.equal(retries.length, 0, 'no drift means no forced retry beyond the registration')
})
