import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import * as PiAiPlugin from '@deepseek-ai/dsh-llm-pi-ai'
import { probeHttpModel, probeStreamModel, statusFromError } from '../src/host/provider-probe.js'

const model = { id: 'manual' }
const cases = [
  ['model parameter without a message', 404, { error: { type: 'invalid_request_error', param: 'model' } }, true],
  ['missing model parameter', 404, { error: { type: 'not_found_error', param: 'model' } }, true],
  ['model parameter with a generic message', 404, { error: { type: 'invalid_request_error', param: 'model', message: 'model is required' } }, true],
  ['model parameter in a gateway detail', 404, { detail: { code: 'not_found_error', param: 'model' } }, true],
  ['other parameter missing', 404, { error: { type: 'not_found_error', param: 'input' } }, false],
  ['bad request without a model id', 400, { error: { type: 'invalid_request_error', param: 'model' } }, false],
  ['route failure with a model parameter', 404, { error: { type: 'not_found_error', param: 'model', message: 'The endpoint for this model was not found' } }, false],
  ['model parameter on a denied request', 403, { error: { type: 'not_found_error', param: 'model' } }, false, 'AUTH'],
  ['model parameter with an unrelated outer type', 404, { type: 'not_found_error', error: { param: 'model' } }, false],
  ['bare SDK denial', 403, { error: { message: "403 Model 'manual' does not exist" } }, false],
  ['wrapped model name', 404, { error: { type: 'not_found_error', message: '404 model: manual' } }, true],
  ['wrapped invalid model', 400, { error: { message: '400 Invalid model: manual' } }, true],
  ['explicit model code in detail', 404, { detail: { code: 'model_not_found', message: 'unavailable' } }, true],
  ['nested error detail', 400, { error: { detail: { type: 'not_found_error', message: 'model: manual' } } }, true],
  ['wrapped HTTP code', 404, { error: { code: 'HTTP_403', message: 'model_not_found' } }, false],
  ['past tense', 404, { error: { type: 'not_found_error', message: 'The requested model was not found.' } }, true],
  ['explicit unknown code', 400, { error: { code: 'unknown_model', message: 'rejected' } }, true],
  ['explicit missing code', 404, { code: 'no_such_model' }, true],
  ['invalid model name', 400, { error: { message: 'Invalid model: manual' } }, true],
  ['unknown model name', 400, { error: { message: 'Model manual is unknown' } }, true],
  ['missing model name', 404, { message: 'No such model: manual' }, true],
  ['model parameter', 400, { error: { param: 'model', code: 'invalid_value' } }, true],
  ['unrelated parameter', 400, { error: { param: 'temperature', code: 'invalid_value' } }, false],
  ['missing endpoint', 404, { message: 'The route for this model was not found.' }, false],
  ['invalid model setting', 400, { message: 'Invalid model parameter: temperature' }, false],
  ['prefixed Anthropic error', 404, { type: 'error', error: { type: 'not_found_error', message: 'model: manual' } }, true],
  ['prefixed unknown model', 400, { error: 'unknown model' }, true],
  ['model-specific code', 404, { error: { code: 'model_not_found', message: 'unavailable' } }, true],
  ['Gemini model name', 404, { error: { message: 'models/manual is not found' } }, true],
  ['nested gateway detail', 404, { detail: { message: "Model 'manual' does not exist" } }, true],
  ['nested gateway detail field', 400, { detail: { detail: 'unknown model' } }, true],
  ['nested endpoint detail', 404, { detail: { message: 'The endpoint for this model does not exist' } }, false],
  ['nested forbidden detail', 403, { detail: { message: "Model 'manual' does not exist" } }, false, 'AUTH'],
  ['nested rate limit detail', 429, { detail: { message: "Model 'manual' does not exist" } }, false, 'RATE_LIMIT'],
  ['nested validation list', 400, { detail: [{ message: 'unknown model' }] }, false],
  ['endpoint for this model', 404, { error: { message: 'The /v1/messages endpoint for this model is not found' } }, false],
  ['missing route', 404, { error: { message: 'The route for model does not exist' } }, false],
  ['model id containing a route word', 404, { error: { message: "The model 'my-endpoint-v2' does not exist" } }, true],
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

test('unquoted missing model errors must name the requested model', async () => {
  for (const [id, message, expected] of [
    ['gpt-4o-mini', 'Model gpt-4o-mini does not exist', true],
    ['foo-bar', 'model foo-bar not found', true],
    ['acme/v2.1', 'Model acme/v2.1 was not found', true],
    ['foo-bar', 'model endpoint not found', undefined],
    ['foo-bar', 'model parameter not found', undefined],
    ['foo-bar', 'The route for model foo-bar does not exist', undefined],
    ['foo-bar', 'Model other not found', undefined],
  ]) {
    const body = JSON.stringify({ error: { message } })
    const direct = await probeHttpModel({
      baseURL: 'https://example.invalid/v1', api: 'openai-completions', model: id,
      fetchImpl: async () => new Response(body, { status: 404 }),
    })
    assert.equal(direct.modelMissing, expected, message)
    for (const selected of [id, { id }]) {
      const saved = await probeStreamModel({
        provider: 'test', model: selected,
        llm: { stream() { throw new Error('404 ' + body) } },
      })
      assert.equal(saved.modelMissing, expected, message)
    }
  }
})

test('an explicit SSE error supports nested gateway detail without classifying a missing route as model missing', async () => {
  for (const [message, expected] of [
    ["Model 'manual' does not exist", true],
    ['Model manual does not exist', true],
    ['Model endpoint not found', false],
    ['The endpoint for this model does not exist', false],
  ]) {
    const payload = { type: 'error', detail: { message } }
    const result = await probeHttpModel({
      baseURL: 'https://example.invalid/v1', api: 'openai-completions', model: model.id,
      fetchImpl: async () => new Response(`data: ${JSON.stringify(payload)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }),
    })
    assert.equal(result.ok, false)
    assert.equal(result.modelMissing, expected ? true : undefined)
    assert.equal(result.error, message)
  }
})

test('normalized authentication blocks missing-model claims without a status', async () => {
  const result = await probeStreamModel({ llm: { stream() {
    throw Object.assign(new Error('model_not_found'), { code: 'AUTH' })
  } }, provider: 'test', model })
  assert.equal(result.code, 'AUTH')
  assert.equal(result.modelMissing, undefined)
})

test('wrapped errors preserve auth, rate limit and server diagnostics', async () => {
  for (const fields of [{ status: 403 }, { statusCode: '500' }, { type: 'rate_limit_error' }, { status: 429 }]) {
    const payload = JSON.stringify({ error: { ...fields, code: 'model_not_found', message: 'model not found' } })
    for (const sse of [true, false]) {
      const result = await probeHttpModel({
        baseURL: 'https://example.invalid/v1', api: 'openai-completions', model: model.id,
        fetchImpl: async () => new Response(sse ? 'data: ' + payload + '\n\n' : payload,
          { headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' } }),
      })
      assert.equal(result.modelMissing, undefined)
      assert.equal(result.error, 'model not found')
    }
  }
})

test('stream status and route diagnostics take precedence over model text', async () => {
  for (const failure of [
    { statusCode: 403, message: 'model_not_found' },
    { message: 'Request failed with status code 429: model_not_found' },
    { message: 'Upstream returned 500: model not found' },
    { message: 'HTTP/1.1 403: model not found' },
    { message: "404 Route to model 'manual' not found" },
    { message: '404 The endpoint for the model is not found' },
  ]) {
    const result = await probeStreamModel({ llm: { stream() { throw failure } }, provider: 'test', model })
    assert.equal(result.modelMissing, undefined, failure.message)
  }
})

test('pinned Responses adapter matches direct HTTP diagnostics', async t => {
  let response
  const requests = []
  const server = createServer((req, res) => {
    requests.push([req.method, req.url])
    req.resume()
    res.writeHead(response.status, { 'content-type': response.mime, 'retry-after': '0' })
    res.end(response.body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`
  const root = new Context()
  await root.plugin(LlmRuntime)
  await root.plugin(PiAiPlugin, {
    providers: {
      'probe-relay': { displayName: 'Probe Relay', api: 'openai-responses', baseURL, apiKeyEnv: 'TEST_PROBE_RESPONSES_KEY', models: [{ id: 'manual' }] },
    },
  })
  await new Promise(resolve => root.inject(['llm'], resolve))
  t.after(() => root.fiber.dispose())
  const oldKey = process.env.TEST_PROBE_RESPONSES_KEY
  process.env.TEST_PROBE_RESPONSES_KEY = 'test-fixture-key'
  t.after(() => {
    if (oldKey === undefined) delete process.env.TEST_PROBE_RESPONSES_KEY
    else process.env.TEST_PROBE_RESPONSES_KEY = oldKey
  })

  const outcomes = [
    [404, { error: { type: 'not_found_error', message: 'model: manual' } }, true],
    [404, { error: { message: 'The endpoint for this model does not exist' } }, false],
    [404, { detail: { message: "Model 'manual' does not exist" } }, true],
    [404, { detail: { message: 'The endpoint for this model does not exist' } }, false],
    [400, '400 unknown model', true],
    [500, { error: { code: 'model_not_found', message: 'internal failure' } }, false],
    [429, { error: { code: 'model_not_found', message: 'rate limited' } }, false],
    [404, { error: { message: 'Cannot POST /v1/models/responses: not found' } }, false],
  ]
  for (const [status, payload, expected] of outcomes) {
    response = { status, body: typeof payload === 'string' ? payload : JSON.stringify(payload), mime: typeof payload === 'string' ? 'text/plain' : 'application/json' }
    const first = requests.length
    const direct = await probeHttpModel({ baseURL, api: 'openai-responses', model: 'manual', apiKey: 'test-fixture-key' })
    const saved = await probeStreamModel({ llm: root.llm, provider: 'probe-relay', model: 'manual', signal: AbortSignal.timeout(10_000) })
    assert.ok(requests.length >= first + 2, JSON.stringify({ direct, saved, requests }))
    assert.ok(requests.slice(first).every(([method, path]) => method === 'POST' && path === '/v1/responses'))
    for (const result of [direct, saved]) {
      assert.equal(result.ok, false)
      assert.equal(result.status, status, JSON.stringify(result))
      assert.equal(result.modelMissing, expected ? true : undefined, JSON.stringify(result))
    }
  }
})

for (const [message, expected] of [
  ['DeepSeek API error (404): {"error":{"type":"not_found_error","message":"model: manual"}}', true],
  ['400 unknown model', true],
  ['model_not_found', false],
  ['500 model_not_found', false],
  ['404 {"error":{"code":"server_error","message":"model_not_found"}}', false],
]) {
  test(`generic SERVER envelope respects the actual status: ${message}`, async () => {
    const result = await probeStreamModel({ llm: { async *stream() {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message } } }
    } }, provider: 'test', model })
    assert.equal(result.modelMissing, expected ? true : undefined)
  })
}

test('leading durations and counts are not HTTP statuses', () => {
  for (const message of ['401 ms elapsed before abort', '404 items returned', '500 models returned', '500 tokens exceeded']) {
    assert.equal(statusFromError({ message }), undefined, message)
  }
  assert.equal(statusFromError({ message: '404 Not Found' }), 404)
  assert.equal(statusFromError({ message: 'HTTP 500: internal error' }), 500)
})

for (const payload of [
  { type: 'error', detail: { status: 403, message: 'model_not_found' } },
  { type: 'error', detail: { type: 'rate_limit_error', message: 'model_not_found' } },
  { error: { detail: { code: 'permission_denied', message: 'model_not_found' } } },
  { error: { message: "403 Model 'manual' does not exist" } },
  { error: { message: "429 The model 'manual' was not found" } },
  { error: { message: "500 Model 'manual' not found" } },
  { error: { message: '404 403 model_not_found' } },
  { error: { message: 'HTTP 403: model_not_found' } },
  { error: { message: 'Upstream returned 500: model not found' } },
]) {
  test(`wrapped diagnostics take precedence in JSON and SSE: ${JSON.stringify(payload)}`, async () => {
    const json = JSON.stringify(payload)
    for (const sse of [true, false]) {
      const result = await probeHttpModel({
        baseURL: 'https://example.invalid/v1', api: 'openai-completions', model: model.id,
        fetchImpl: async () => new Response(sse ? 'data: ' + json + '\n\n' : json,
          { headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' } }),
      })
      assert.equal(result.ok, false)
      assert.equal(result.modelMissing, undefined)
    }
  })
}

for (const [failure, status, missing] of [
  [{ message: 'model_not_found' }, undefined, false],
  [{ code: 'UNKNOWN_MODEL', message: 'unavailable' }, undefined, true],
  [{ message: "403 Model 'manual' does not exist" }, 403, false],
  [{ code: 'PI_AI_ERROR', message: "429 The model 'manual' was not found" }, 429, false],
  [{ code: 'SERVER', message: "404 The model 'manual' does not exist" }, 404, true],
  [{ message: '400 Invalid model: manual' }, 400, true],
  [{ message: '404 No such model: manual' }, 404, true],
  [{ type: 'not_found_error', message: '404 model: manual' }, 404, true],
  [{ status: 404, message: '404 Missing endpoint' }, 404, false],
]) {
  test(`stream throws and finishes preserve SDK diagnostics: ${failure.message}`, async () => {
    for (const throws of [true, false]) {
      const result = await probeStreamModel({ llm: { async *stream() {
        if (throws) throw Object.assign(new Error(failure.message), failure)
        yield { type: 'finish', reason: { kind: 'error', failure } }
      } }, provider: 'test', model })
      assert.equal(result.status, status)
      assert.equal(result.modelMissing, missing ? true : undefined)
      assert.equal(result.error, failure.message)
    }
  })
}
