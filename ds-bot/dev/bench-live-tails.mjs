import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '../index.js'
import { fakeContext } from '../test/fake-ctx.js'

// Real state handler, in-process HTTP serialization and JSON parse; synthetic inputs.
const home = mkdtempSync(join(tmpdir(), 'dsb-poll-'))
const ctx = fakeContext()
const workspace = { id: 'w', path: home }
Object.assign(ctx, {
  llm: { listProviders: () => [], listModels: async () => [] },
  workspaceRegistry: { get: () => workspace, resolveByPath: async () => workspace, create: async () => workspace, archiveSession: async () => {} },
  sessionController: { create: async () => ({ sessionId: 'first' }), selectModel: async () => {}, resolveAgent: async id => ({ agent: { session: { id }, inbox: { nextStep: [], nextTurn: [] } } }) },
  sessionTitle: { rename: async () => {} }, sessions: { flush: async () => {} },
})
let route
const register = ctx.connection.fetch.register
ctx.connection.fetch.register = options => { route = options; return register(options) }
const rt = createRuntime(ctx, { home })
async function poll(payload) {
  const response = await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint: 'state', payload }),
  }))
  const raw = await response.text()
  const result = JSON.parse(raw)
  assert.equal(result.ok, true, result.error?.message)
  return [result.value, Buffer.byteLength(raw)]
}
try {
  const [initial] = await poll({})
  const seed = Object.values(rt.state.bots)[0]
  assert.ok(seed)
  const count = Number(process.argv[2] ?? 80)
  const size = Number(process.argv[3] ?? 512)
  const samples = Number(process.argv[4] ?? 300)
  const ids = Array.from({ length: count }, (_, i) => i === 0 ? seed.id : 'synthetic-' + i)
  const rows = Object.fromEntries(ids.map(id => [id, { lastAt: 1, preview: '测'.repeat(size) }]))
  rt.state.bots = Object.fromEntries(ids.map(id => [id, { ...seed, id, name: id, sessionId: id }]))
  rt.chatOf = id => id
  rt.chatTail = id => rows[id]
  rt.latestTurnOf = () => 1
  const jobs = Object.fromEntries(Array.from({ length: 120 }, (_, i) => ['job-' + i, { since: i, taskId: 'schedule-' + i }]))
  rt.workView = () => jobs
  const activity = Object.fromEntries(ids.map(id => [id, 'working']))
  rt.activityView = () => activity
  rt.bumpLive('botTails', 'work', 'activity')
  const request = { liveVersions: {}, since: initial.revision, models: initial.modelsKey, patchTails: true }
  const [full] = await poll(request)
  assert.equal(Object.keys(full.botTails).length, count)
  request.live = full.liveKey
  request.liveVersions = full.liveVersions
  for (const mode of ['quiet', 'work', 'tail']) {
    const times = []
    let bytes = 0
    for (let i = -40; i < samples; i++) {
      if (mode === 'work') jobs['job-0'].since++
      if (mode === 'tail') rows[ids[0]].lastAt++
      if (mode !== 'quiet') rt.bumpLive(mode === 'work' ? 'work' : 'botTails')
      const start = performance.now()
      const [value, length] = await poll(request)
      const elapsed = performance.now() - start
      assert.ok(value.unchanged)
      if (mode !== 'quiet') assert.notEqual(value.liveKey, request.live)
      if (mode === 'work') assert.equal(value.work.bots['job-0'].since, jobs['job-0'].since)
      if (mode === 'tail') assert.equal((value.botTails ?? value.tailPatch)[ids[0]].lastAt, rows[ids[0]].lastAt)
      Object.assign(request.liveVersions, value.liveVersions)
      request.live = value.liveKey
      if (i >= 0) { times.push(elapsed); bytes += length }
    }
    times.sort((a, b) => a - b)
    console.log(JSON.stringify({ mode, count, size, samples, p50: times[Math.floor(samples * .5)], p95: times[Math.floor(samples * .95)], bytes: Math.round(bytes / samples) }))
  }
} finally {
  await ctx.dispose()
  rmSync(home, { recursive: true, force: true })
}
