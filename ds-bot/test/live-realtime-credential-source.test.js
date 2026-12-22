import assert from 'node:assert/strict'
import { test } from 'node:test'
import { liveVoiceRoutes } from '../src/host/live-realtime.js'

// A gateway base URL in any launch-environment layer (process env, project .env or the
// user .env) means the matching default credential ref from that environment is the
// gateway's key, never an official API key. The local credential provider reports all
// three environment layer ids, so ALL of them must fail closed here.
const PROVIDERS = {
  openai: {
    list: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: { ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } },
    envName: 'OPENAI_BASE_URL',
    keyRef: 'OPENAI_API_KEY',
    credentialValue: 'sk-official-openai',
  },
  gemini: {
    list: [{ provider: 'google', settingsNs: 'llm', settingsPath: ['google'] }],
    settings: { ns: 'llm', value: { google: { baseURL: 'https://generativelanguage.googleapis.com/v1beta' } } },
    envName: 'GEMINI_BASE_URL',
    keyRef: 'GEMINI_API_KEY',
    credentialValue: 'gm-official-key',
  },
}

function makeRoutes(provider, { source, configured = true } = {}) {
  const cfg = PROVIDERS[provider]
  const fetchCalls = []
  const rt = {
    ctx: {
      llm: { listConfigurableProviders: () => cfg.list },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async ref => (ref === cfg.keyRef && configured
              ? { configured: true, ...(source ? { source } : {}) }
              : { configured: false }),
            resolve: async ref => (ref === cfg.keyRef && configured
              ? { value: cfg.credentialValue, ...(source ? { source } : {}) }
              : undefined),
          }
        }
        if (name === 'settings') return { describe: () => [cfg.settings] }
        if (name === 'launchEnvironment') {
          return {
            get: key => (key === cfg.envName ? { value: 'https://gateway.corp.example/v1' } : undefined),
          }
        }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  }
  const routes = liveVoiceRoutes(rt, {
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init })
      if (url.includes('/v1/realtime/sessions')) {
        return { ok: true, status: 200, json: async () => ({ client_secret: { value: 'eph-openai' } }) }
      }
      return { ok: true, status: 200, json: async () => ({ name: 'auth_tokens/eph-gemini' }) }
    },
  })
  return { routes, fetchCalls }
}

test('liveVoiceRoutes blocks env, project-env and user-env credentials behind a gateway base URL for OpenAI and Gemini', async () => {
  for (const provider of ['openai', 'gemini']) {
    for (const source of ['env', 'project-env', 'user-env', undefined]) {
      const { routes, fetchCalls } = makeRoutes(provider, { source })
      const status = await routes['live-realtime-status'].handler({})
      assert.equal(
        status.providers[provider].configured,
        false,
        `${provider} credential source ${String(source)} must be blocked when ${PROVIDERS[provider].envName} points at a gateway`,
      )
      await assert.rejects(
        routes['live-realtime-session'].handler({ body: { provider } }),
        error => error?.code === 'bot/unavailable',
        `${provider} session must refuse a ${String(source)} credential blocked by the gateway env URL`,
      )
      assert.equal(fetchCalls.length, 0, `${provider} ${String(source)} must never reach the official endpoint`)
    }
  }
})

test('liveVoiceRoutes still allows a persistent file credential when a gateway env URL is active for OpenAI and Gemini', async () => {
  for (const provider of ['openai', 'gemini']) {
    const { routes, fetchCalls } = makeRoutes(provider, { source: 'file' })
    const status = await routes['live-realtime-status'].handler({})
    assert.equal(status.providers[provider].configured, true, `${provider} file credential must stay usable`)
    const session = await routes['live-realtime-session'].handler({ body: { provider } })
    assert.equal(session.provider, provider)
    assert.equal(fetchCalls.length, 1)
    if (provider === 'openai') {
      assert.equal(fetchCalls[0].init.headers.Authorization, `Bearer ${PROVIDERS[provider].credentialValue}`)
    } else {
      assert.equal(fetchCalls[0].init.headers['x-goog-api-key'], PROVIDERS[provider].credentialValue)
    }
  }
})
