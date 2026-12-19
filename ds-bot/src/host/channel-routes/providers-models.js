// Channel routes for model catalog, presets, reasoning efforts, thinking time, providers, and ChatGPT OAuth.

export function registerProviderModelRoutes(register, rt, { modelsKey }) {
  register('models-catalog', {
    models: {
      readOnly: true,
      handler: async () => {
        await rt.catalog({ fresh: true })
        return { modelsKey: modelsKey() }
      },
    },
    presets: {
      readOnly: true,
      handler: async () => rt.agentPresetCatalog(),
    },
    efforts: {
      readOnly: true,
      handler: async ({ body }) => (await rt.reasoningOf(String(body.ref ?? ''))) ?? { efforts: [] },
    },
    thinking: {
      readOnly: true,
      handler: async ({ body }) => {
        const sessionId = String(body.sessionId ?? '')
        const turn = Number(body.turn)
        if (!Number.isFinite(turn) || rt.selfOf(sessionId) === undefined) return null
        await rt.load()
        const ms = await rt.thinkingOf(sessionId, turn)
        return ms === undefined ? {} : { ms }
      },
    },
  })

  register('provider-admin', {
    providers: {
      readOnly: true,
      handler: async () => rt.providersView(),
    },
    'provider-key': {
      readOnly: false,
      handler: async ({ body }) => {
        if (body.value === null) await rt.clearProviderKey(String(body.provider ?? ''))
        else await rt.setProviderKey(String(body.provider ?? ''), body.value)
        return rt.providersView()
      },
    },
    'provider-add': {
      readOnly: false,
      handler: async ({ body }) => rt.addProvider(body),
    },
    'provider-models': {
      readOnly: true,
      handler: async ({ body }) => rt.discoverModels(body),
    },
    'provider-detail': {
      readOnly: true,
      handler: async ({ body }) => rt.providerDetail(String(body.provider ?? ''), { custom: body.custom === true }),
    },
    'provider-save': {
      readOnly: false,
      handler: async ({ body }) => rt.saveProvider(body),
    },
    'provider-remove': {
      readOnly: false,
      handler: async ({ body }) => rt.removeProvider(String(body.provider ?? '')),
    },
  })

  register('chatgpt', {
    chatgpt: {
      readOnly: true,
      handler: async () => rt.chatgpt(),
    },
    'chatgpt-sign-in': {
      readOnly: false,
      handler: async ({ body }) => rt.chatgptSignIn(body),
    },
    'chatgpt-cancel': {
      readOnly: false,
      handler: async () => rt.chatgptCancel(),
    },
    'chatgpt-sign-out': {
      readOnly: false,
      handler: async () => rt.chatgptSignOut(),
    },
    'chatgpt-models': {
      readOnly: false,
      handler: async () => rt.chatgptModels(),
    },
  })
}
