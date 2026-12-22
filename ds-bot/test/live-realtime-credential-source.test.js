import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import { liveVoiceRoutes } from '../src/host/live-realtime.js'

// A gateway base URL in any launch-environment layer (process env, project .env or the
// user .env) means the matching default credential ref from that environment is the
// gateway's key, never an official API key. The local credential provider reports all
// three environment layer ids, so ALL of them must fail closed here. The snapshot is
// the real DSH layered one because `get()` only exposes the winning layer while the
// credential provider can still fall back to a lower layer.
const GATEWAY_BASE = 'https://gateway.corp.example/v1'

const PROVIDERS = {
  openai: {
    list: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settingsKey: 'openai',
    officialBase: 'https://api.openai.com/v1',
    envName: 'OPENAI_BASE_URL',
    keyRef: 'OPENAI_API_KEY',
    credentialValue: 'sk-official-openai',
  },
  gemini: {
    list: [{ provider: 'google', settingsNs: 'llm', settingsPath: ['google'] }],
    settingsKey: 'google',
    officialBase: 'https://generativelanguage.googleapis.com/v1beta',
    envName: 'GEMINI_BASE_URL',
    keyRef: 'GEMINI_API_KEY',
    credentialValue: 'gm-official-key',
  },
}

function makeRoutes(provider, { source, configured = true, writable, settingsBase = 'default', layers, keyRef, apiKeyEnv } = {}) {
  const cfg = PROVIDERS[provider]
  const base = settingsBase === 'default' ? cfg.officialBase : settingsBase
  const credentialRef = keyRef ?? cfg.keyRef
  const settingsNode = {
    ...(base ? { baseURL: base } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
  }
  const launchEnvironment = createLaunchEnvironmentSnapshot([
    { source: 'process', values: layers?.process ?? (layers === undefined ? { [cfg.envName]: GATEWAY_BASE } : {}) },
    { source: 'project-env', values: layers?.project ?? {} },
    { source: 'user-env', values: layers?.user ?? {} },
  ])
  const sourceField = typeof source === 'string' ? { source } : {}
  const writableField = typeof writable === 'boolean' ? { writable } : {}
  const fetchCalls = []
  const rt = {
    ctx: {
      llm: { listConfigurableProviders: () => cfg.list },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async ref => (ref === credentialRef && configured
              ? { configured: true, ...sourceField, ...writableField }
              : { configured: false }),
            // Real DSH credentials.resolve() returns only { value, source }; the
            // writable/source metadata comes from describe().
            resolve: async ref => (ref === credentialRef && configured
              ? { value: cfg.credentialValue, ...sourceField }
              : undefined),
          }
        }
        if (name === 'settings') {
          return {
            describe: () => [{ ns: 'llm', value: { [cfg.settingsKey]: settingsNode } }],
          }
        }
        if (name === 'launchEnvironment') return launchEnvironment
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
    const cfg = PROVIDERS[provider]
    const cases = [
      ['env', { process: { [cfg.envName]: GATEWAY_BASE } }],
      ['project-env', { project: { [cfg.envName]: GATEWAY_BASE } }],
      ['user-env', { user: { [cfg.envName]: GATEWAY_BASE } }],
      [undefined, { process: { [cfg.envName]: GATEWAY_BASE } }],
    ]
    for (const [source, layers] of cases) {
      const { routes, fetchCalls } = makeRoutes(provider, { source, layers })
      const status = await routes['live-realtime-status'].handler({})
      assert.equal(
        status.providers[provider].configured,
        false,
        `${provider} credential source ${String(source)} must be blocked when ${cfg.envName} points at a gateway`,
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

test('an official project-env base URL does not mask a lower user-env gateway URL and credential', async () => {
  for (const provider of ['openai', 'gemini']) {
    const cfg = PROVIDERS[provider]
    // The winning (project-env) layer says official; the credential provider falls back
    // to the user .env for the gateway key, which must still be blocked.
    const layers = {
      project: { [cfg.envName]: cfg.officialBase },
      user: { [cfg.envName]: GATEWAY_BASE, [cfg.keyRef]: 'sk-user-gateway' },
    }
    const blocked = makeRoutes(provider, { source: 'user-env', settingsBase: null, layers })
    const status = await blocked.routes['live-realtime-status'].handler({})
    assert.equal(
      status.providers[provider].configured,
      false,
      `${provider} user-env gateway URL must stay blocked behind an official project-env base URL`,
    )
    await assert.rejects(
      blocked.routes['live-realtime-session'].handler({ body: { provider } }),
      error => error?.code === 'bot/unavailable',
    )
    assert.equal(blocked.fetchCalls.length, 0, `${provider} must not send the user-env gateway key to the official endpoint`)

    // A persistent file credential still outranks the env layers and is allowed.
    const stored = makeRoutes(provider, { source: 'file', settingsBase: null, layers })
    const storedStatus = await stored.routes['live-realtime-status'].handler({})
    assert.equal(storedStatus.providers[provider].configured, true)
    await stored.routes['live-realtime-session'].handler({ body: { provider } })
    assert.equal(stored.fetchCalls.length, 1)
  }
})

test('liveVoiceRoutes rejects whitespace-only credential sources and non-writable credentials under a gateway env URL', async () => {
  for (const provider of ['openai', 'gemini']) {
    const cfg = PROVIDERS[provider]
    const spaced = makeRoutes(provider, {
      source: ' user-env ',
      layers: { user: { [cfg.envName]: GATEWAY_BASE } },
    })
    const spacedStatus = await spaced.routes['live-realtime-status'].handler({})
    assert.equal(spacedStatus.providers[provider].configured, false, `${provider} must trim the credential source before matching`)
    assert.equal(spaced.fetchCalls.length, 0)

    const readonly = makeRoutes(provider, { source: 'file', writable: false })
    const readonlyStatus = await readonly.routes['live-realtime-status'].handler({})
    assert.equal(readonlyStatus.providers[provider].configured, false, `${provider} must reject a source with writable === false`)
    await assert.rejects(
      readonly.routes['live-realtime-session'].handler({ body: { provider } }),
      error => error?.code === 'bot/unavailable',
    )
    assert.equal(readonly.fetchCalls.length, 0)
  }
})

test('an official project-env base URL does not mask a lower user-env gateway URL for an explicit apiKeyEnv without profile baseURL', async () => {
  for (const provider of ['openai', 'gemini']) {
    const cfg = PROVIDERS[provider]
    const apiKeyEnv = provider === 'openai' ? 'CORP_OPENAI_KEY' : 'CORP_GEMINI_KEY'
    const layers = {
      project: { [cfg.envName]: cfg.officialBase },
      user: { [cfg.envName]: GATEWAY_BASE, [apiKeyEnv]: 'corp-gateway-key' },
    }
    const { routes, fetchCalls } = makeRoutes(provider, {
      keyRef: apiKeyEnv,
      apiKeyEnv,
      settingsBase: null,
      source: 'user-env',
      layers,
    })
    const status = await routes['live-realtime-status'].handler({})
    assert.equal(
      status.providers[provider].configured,
      false,
      `${provider} explicit apiKeyEnv resolved from an env base URL must be blocked when any layer has a gateway URL`,
    )
    await assert.rejects(
      routes['live-realtime-session'].handler({ body: { provider } }),
      error => error?.code === 'bot/unavailable',
    )
    assert.equal(fetchCalls.length, 0)
  }
})
