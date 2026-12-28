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

function makeRoutes(provider, { source, describeSource, resolveSource, configured = true, writable, settingsBase = 'default', layers, keyRef, apiKeyEnv } = {}) {
  const cfg = PROVIDERS[provider]
  const base = settingsBase === 'default' ? cfg.officialBase : settingsBase
  const credentialRef = keyRef ?? cfg.keyRef
  const settingsNode = {
    ...(typeof base === 'string' ? { baseURL: base } : {}),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
  }
  const launchEnvironment = createLaunchEnvironmentSnapshot([
    { source: 'process', values: layers?.process ?? (layers === undefined ? { [cfg.envName]: GATEWAY_BASE } : {}) },
    { source: 'project-env', values: layers?.project ?? {} },
    { source: 'user-env', values: layers?.user ?? {} },
  ])
  const effectiveDescribeSource = describeSource !== undefined ? describeSource : source
  const effectiveResolveSource = resolveSource !== undefined ? resolveSource : source
  const describeSourceField = typeof effectiveDescribeSource === 'string' ? { source: effectiveDescribeSource } : {}
  const resolveSourceField = typeof effectiveResolveSource === 'string' ? { source: effectiveResolveSource } : {}
  const writableField = typeof writable === 'boolean' ? { writable } : {}
  const fetchCalls = []
  const rt = {
    ctx: {
      llm: { listConfigurableProviders: () => cfg.list },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async ref => (ref === credentialRef && configured
              ? { configured: true, ...describeSourceField, ...writableField }
              : { configured: false }),
            // Real DSH credentials.resolve() returns only { value, source }.
            resolve: async ref => (ref === credentialRef && configured
              ? { value: cfg.credentialValue, ...resolveSourceField }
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
      if (url.includes('/v1/realtime/client_secrets') || url.includes('/v1/realtime/sessions')) {
        return { ok: true, status: 200, json: async () => ({ value: 'eph-openai', client_secret: { value: 'eph-openai' } }) }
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

test('liveVoiceRoutes rejects empty, whitespace-only, and padded env credential sources while allowing read-only persistent stores', async () => {
  for (const provider of ['openai', 'gemini']) {
    const cfg = PROVIDERS[provider]
    for (const badSource of ['', '   ', '\t\n', ' env ', ' project-env ', ' user-env ', 'USER-ENV']) {
      const blocked = makeRoutes(provider, {
        source: badSource,
        layers: { user: { [cfg.envName]: GATEWAY_BASE } },
      })
      const status = await blocked.routes['live-realtime-status'].handler({})
      assert.equal(
        status.providers[provider].configured,
        false,
        `${provider} must reject credential source ${JSON.stringify(badSource)} under a gateway env URL`,
      )
      await assert.rejects(
        blocked.routes['live-realtime-session'].handler({ body: { provider } }),
        error => error?.code === 'bot/unavailable',
      )
      assert.equal(blocked.fetchCalls.length, 0)
    }

    // DSH's `writable: false` means the provider cannot write this ref (e.g. a
    // read-only enterprise secret store); it must NOT be conflated with env layers.
    const readonlyStore = makeRoutes(provider, { source: 'corp-store', writable: false })
    const readonlyStatus = await readonlyStore.routes['live-realtime-status'].handler({})
    assert.equal(readonlyStatus.providers[provider].configured, true, `${provider} must allow non-env read-only persistent stores`)
    const session = await readonlyStore.routes['live-realtime-session'].handler({ body: { provider } })
    assert.equal(session.provider, provider)
    assert.equal(readonlyStore.fetchCalls.length, 1)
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

test('empty or whitespace base URL placeholders in higher env layers do not bypass explicit apiKeyEnv gateway isolation', async () => {
  for (const provider of ['openai', 'gemini']) {
    const cfg = PROVIDERS[provider]
    const apiKeyEnv = provider === 'openai' ? 'CORP_OPENAI_KEY' : 'CORP_GEMINI_KEY'
    const placeholderCases = [
      {
        label: 'project-env empty placeholder over user-env gateway',
        layers: { project: { [cfg.envName]: '' }, user: { [cfg.envName]: GATEWAY_BASE, [apiKeyEnv]: 'corp-gateway-key' } },
        source: 'user-env',
        settingsBase: null,
      },
      {
        label: 'project-env whitespace placeholder over user-env gateway',
        layers: { project: { [cfg.envName]: '   ' }, user: { [cfg.envName]: GATEWAY_BASE, [apiKeyEnv]: 'corp-gateway-key' } },
        source: 'user-env',
        settingsBase: null,
      },
      {
        label: 'process empty placeholder over project-env gateway',
        layers: { process: { [cfg.envName]: '' }, project: { [cfg.envName]: GATEWAY_BASE, [apiKeyEnv]: 'corp-gateway-key' } },
        source: 'project-env',
        settingsBase: null,
      },
      {
        label: '3-layer stack with process whitespace, project official, and user gateway',
        layers: {
          process: { [cfg.envName]: ' \t ' },
          project: { [cfg.envName]: cfg.officialBase },
          user: { [cfg.envName]: GATEWAY_BASE, [apiKeyEnv]: 'corp-gateway-key' },
        },
        source: 'user-env',
        settingsBase: '   ',
      },
    ]

    for (const tc of placeholderCases) {
      const blocked = makeRoutes(provider, {
        keyRef: apiKeyEnv,
        apiKeyEnv,
        settingsBase: tc.settingsBase,
        source: tc.source,
        layers: tc.layers,
      })
      const status = await blocked.routes['live-realtime-status'].handler({})
      assert.equal(status.providers[provider].configured, false, `${provider} (${tc.label}) status must fail closed`)
      await assert.rejects(
        blocked.routes['live-realtime-session'].handler({ body: { provider } }),
        error => error?.code === 'bot/unavailable',
        `${provider} (${tc.label}) session must fail closed`,
      )
      assert.equal(blocked.fetchCalls.length, 0)

      // Launch-environment fallback must also stay blocked when credentials has no entry.
      const envOnly = makeRoutes(provider, {
        keyRef: apiKeyEnv,
        apiKeyEnv,
        configured: false,
        settingsBase: tc.settingsBase,
        layers: tc.layers,
      })
      assert.equal((await envOnly.routes['live-realtime-status'].handler({})).providers[provider].configured, false)
      await assert.rejects(
        envOnly.routes['live-realtime-session'].handler({ body: { provider } }),
        error => error?.code === 'bot/unavailable',
      )
      assert.equal(envOnly.fetchCalls.length, 0)

      // A persistent file credential for the same apiKeyEnv remains allowed.
      const stored = makeRoutes(provider, {
        keyRef: apiKeyEnv,
        apiKeyEnv,
        settingsBase: tc.settingsBase,
        source: 'file',
        layers: tc.layers,
      })
      assert.equal((await stored.routes['live-realtime-status'].handler({})).providers[provider].configured, true)
      await stored.routes['live-realtime-session'].handler({ body: { provider } })
      assert.equal(stored.fetchCalls.length, 1)
    }

    // Without any gateway URL in any layer, empty placeholders do not block env credentials.
    const noGateway = makeRoutes(provider, {
      keyRef: apiKeyEnv,
      apiKeyEnv,
      settingsBase: null,
      source: 'user-env',
      layers: { project: { [cfg.envName]: '' }, user: { [apiKeyEnv]: 'official-user-key' } },
    })
    assert.equal((await noGateway.routes['live-realtime-status'].handler({})).providers[provider].configured, true)
    await noGateway.routes['live-realtime-session'].handler({ body: { provider } })
    assert.equal(noGateway.fetchCalls.length, 1)
  }
})

test('resolveCredential uses atomic resolved.source and never lets a concurrent describe() overwrite a blocked env source', async () => {
  for (const provider of ['openai', 'gemini']) {
    const cfg = PROVIDERS[provider]
    // Simulate a TOCTOU race where resolve() returns a gateway key from 'user-env'
    // while a subsequent describe() already observes a newly saved 'file' source.
    const raced = makeRoutes(provider, {
      resolveSource: 'user-env',
      describeSource: 'file',
      writable: true,
      layers: { user: { [cfg.envName]: GATEWAY_BASE } },
    })
    await assert.rejects(
      raced.routes['live-realtime-session'].handler({ body: { provider } }),
      error => error?.code === 'bot/unavailable',
      `${provider} session must reject a user-env resolved secret even if describe() reports file`,
    )
    assert.equal(raced.fetchCalls.length, 0)
  }
})

test('liveVoiceRoutes blocks GOOGLE_GEMINI_BASE_URL, nativeAuth.env gateways, and never lets a default official profile unmask a blocked ref', async () => {
  // GOOGLE_GEMINI_BASE_URL is a documented Gemini gateway env var.
  const googleBase = makeRoutes('gemini', {
    source: 'env',
    settingsBase: null,
    layers: { process: { GOOGLE_GEMINI_BASE_URL: GATEWAY_BASE } },
  })
  assert.equal((await googleBase.routes['live-realtime-status'].handler({})).providers.gemini.configured, false)
  assert.equal(googleBase.fetchCalls.length, 0)

  // Two provider entries sharing OPENAI_API_KEY: an official default entry must NOT unmask
  // a sibling gateway entry pointing at a custom proxy.
  const fetchCalls = []
  const rt = {
    ctx: {
      llm: {
        listConfigurableProviders: () => [
          { provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'], nativeAuth: { env: 'OPENAI_API_KEY' } },
          { provider: 'openai-proxy', settingsNs: 'llm', settingsPath: ['openaiProxy'], defaultApiKeyEnv: 'OPENAI_API_KEY', defaultBaseURL: GATEWAY_BASE },
        ],
      },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async ref => (ref === 'OPENAI_API_KEY' ? { configured: true, source: 'file' } : { configured: false }),
            resolve: async ref => (ref === 'OPENAI_API_KEY' ? { value: 'sk-shared', source: 'file' } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }] }
        if (name === 'launchEnvironment') return createLaunchEnvironmentSnapshot([])
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  }
  const routes = liveVoiceRoutes(rt, { fetchImpl: async (u) => { fetchCalls.push(u); return { ok: true, json: async () => ({}) } } })
  const status = await routes['live-realtime-status'].handler({})
  assert.equal(status.providers.openai.configured, false)
  await assert.rejects(() => routes['live-realtime-session'].handler({ body: { provider: 'openai' } }), err => err?.code === 'bot/unavailable')
  assert.equal(fetchCalls.length, 0)
})

test('liveVoiceRoutes falls back to process.env when launchEnvironment slot is absent and blocks env-sourced credentials behind gateway', async () => {
  const prevBase = process.env.OPENAI_BASE_URL
  process.env.OPENAI_BASE_URL = GATEWAY_BASE
  try {
    const fetchCalls = []
    const makeHost = (source) => ({
      ctx: {
        llm: { listConfigurableProviders: () => [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }] },
        get: (name) => {
          if (name === 'credentials') {
            return {
              describe: async ref => (ref === 'OPENAI_API_KEY' ? { configured: true, source } : { configured: false }),
              resolve: async ref => (ref === 'OPENAI_API_KEY' ? { value: 'sk-test', source } : undefined),
            }
          }
          if (name === 'settings') return { describe: () => [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }] }
          // Intentionally omit launchEnvironment slot to verify process.env fallback.
          return undefined
        },
      },
      botOf: () => ({ id: 'b1', name: 'Coder' }),
      selfOf: id => id,
      load: async () => {},
    })
    const envRoutes = liveVoiceRoutes(makeHost('env'), { fetchImpl: async (u) => { fetchCalls.push(u); return { ok: true, json: async () => ({}) } } })
    assert.equal((await envRoutes['live-realtime-status'].handler({})).providers.openai.configured, false)
    await assert.rejects(() => envRoutes['live-realtime-session'].handler({ body: { provider: 'openai' } }), err => err?.code === 'bot/unavailable')
    assert.equal(fetchCalls.length, 0)

    // Persistent file credential remains allowed when profile explicitly points at official origin.
    const fileRoutes = liveVoiceRoutes(makeHost('file'), {
      fetchImpl: async (u) => { fetchCalls.push(u); return { ok: true, status: 200, json: async () => ({ value: 'eph-ok' }) } },
    })
    assert.equal((await fileRoutes['live-realtime-status'].handler({})).providers.openai.configured, true)
    await fileRoutes['live-realtime-session'].handler({ body: { provider: 'openai' } })
    assert.equal(fetchCalls.length, 1)
  } finally {
    if (prevBase === undefined) delete process.env.OPENAI_BASE_URL
    else process.env.OPENAI_BASE_URL = prevBase
  }
})
