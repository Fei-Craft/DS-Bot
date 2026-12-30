import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, LlmRuntime, createUserMessage } from '@deepseek-ai/dsh-llm'
import { stableCacheKey } from '../src/host/cache-key.js'
import { install } from '../src/host/chatgpt.js'

// Compression indexes a turn during adapter dispatch. Later, tools look up the
// same ledger by the loop's child ID, even if two forks share a parent cache.
for (const order of ['before', 'after']) for (const frozen of [true, false]) {
  test(`compression middleware ${order} DS Bot keeps fork ledgers separate (frozen=${frozen}, #3380)`, async t => {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime)
    const dispatch = new AsyncLocalStorage()
    const ledgers = new Map()
    const wire = []
    class Gateway extends LlmAdapter {
      async resolveModel(provider, id) {
        return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100000 } }
      }
      async *stream({ sessionId, messages }) {
        wire.push(sessionId)
        ledgers.set(dispatch.getStore(), messages[0].content[0].text)
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['gateway'], new Gateway())
    ctx.llm.registerConfigurableProviders([{ provider: 'gateway', settingsNs: 'llm-pi-ai', displayName: 'Gateway', settingsPath: ['providers', 'gateway'] }])
    const original = options => ctx.bail('ds-bot/original-session-id', options)
    const compression = () => ctx.on('llm/stream', (options, next) => {
      const id = original(options) ?? options.sessionId
      assert.equal(original({ ...options }), undefined, 'a copy cannot resolve an ID by digest')
      // Bind the whole lazy stream, including a nested dispatch for frozen requests.
      const iterator = dispatch.run(id, next)[Symbol.asyncIterator]()
      return {
        [Symbol.asyncIterator]() { return this },
        next: () => dispatch.run(id, () => iterator.next()),
      }
    })
    if (order === 'before') compression()
    install({ ctx, cacheAffinityOf: () => 'parent' }, { env: {} })
    if (order === 'after') compression()
    const ask = async (sessionId, text) => {
      const req = { provider: 'gateway', model: 'test', sessionId,
        messages: [createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })] }
      for await (const chunk of ctx.llm.stream(frozen ? Object.freeze(req) : req)) assert.equal(chunk.type, 'finish')
    }
    await Promise.all([ask('child-a', 'alpha'), ask('child-b', 'beta')])
    assert.deepEqual(wire, Array(2).fill(stableCacheKey('session', 'parent')))
    assert.equal(ledgers.get('child-a'), 'alpha')
    assert.equal(ledgers.get('child-b'), 'beta')
    assert.equal(ledgers.size, 2)
  })
}
