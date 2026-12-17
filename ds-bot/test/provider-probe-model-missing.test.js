import assert from 'node:assert/strict'
import { test } from 'node:test'
import { probeHttpModel, probeStreamModel } from '../src/host/provider-probe.js'

const model = { id: 'manual' }
const cases = [
  ['prefixed Anthropic error', 404, { type: 'error', error: { type: 'not_found_error', message: 'model: manual' } }, true],
  ['prefixed unknown model', 400, { error: 'unknown model' }, true],
  ['model-specific code', 404, { error: { code: 'model_not_found', message: 'unavailable' } }, true],
  ['Gemini model name', 404, { error: { message: 'models/manual is not found' } }, true],
  ['route echo', 404, { error: { message: 'Cannot POST /v1/models/responses: not found' } }, false],
  ['Gemini route echo', 404, { error: { message: '/v1beta/models/manual:generateContent not found' } }, false],
  ['forbidden response', 403, { error: { code: 'model_not_found', message: 'Forbidden' } }, false, 'AUTH'],
  ['rate limited response', 429, { error: { code: 'model_not_found', message: 'Rate limited' } }, false, 'RATE_LIMIT'],
]

for (const [title, status, body, expected, code] of cases) {
  test(`direct and saved probe agree: ${title}`, async () => {
    const json = JSON.stringify(body)
    const replies = [
      await probeHttpModel({
        baseURL: 'https://example.invalid/v1', api: 'openai-completions', model: model.id,
        fetchImpl: async () => new Response(json, { status, headers: { 'content-type': 'application/json' } }),
      }),
    ]
    for (const shape of ['throws', 'finish', 'coded']) {
      const failure = { message: shape === 'coded' ? json : `${status} ${json}`, code: shape === 'coded' ? `HTTP_${status}` : code }
      replies.push(await probeStreamModel({ llm: { async *stream() {
        if (shape === 'throws') throw Object.assign(new Error(failure.message), { code })
        yield { type: 'finish', reason: { kind: 'error', failure } }
      } }, provider: 'test', model }))
    }
    for (const result of replies) {
      assert.equal(result.ok, false)
      assert.equal(result.status, status)
      assert.equal(result.modelMissing, expected ? true : undefined)
    }
  })
}

test('normalized authentication blocks missing-model claims without a status', async () => {
  const result = await probeStreamModel({ llm: { stream() {
    throw Object.assign(new Error('model_not_found'), { code: 'AUTH' })
  } }, provider: 'test', model })
  assert.equal(result.code, 'AUTH')
  assert.equal(result.modelMissing, undefined)
})
