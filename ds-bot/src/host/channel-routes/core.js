// Core channel routes: team state polling, model catalog/presets/thinking, preferences, and ChatGPT OAuth.
import { sanitizeSessionQueues } from '../../shared/queue.js'

export function stateRoutes(rt, ch) {
  const { state } = rt
  return {
    state: {
      readOnly: true,
      handler: async ({ body, remote, readOnly }) => {
        if (typeof body.locale === 'string' && /^[a-z]{2,3}(-[\w-]+)?$/i.test(body.locale)) ch.setUiLocale(body.locale)
        if (readOnly === undefined) await rt.bootstrap()
        await rt.prepareStateCatalog()
        await rt.loadSecrets()
        const answer = ch.liveAnswer()
        const { api: _, telemetryPrompt: _tp, releaseNotes: _rn, userQuestions: _uq, sideAppOpens: _sao, corruptSessions: _cs, ...remoteLive } = answer.value
        const liveValue = remote
          ? {
            ...remoteLive,
            ...(Object.hasOwn(remoteLive, 'sessionQueues')
              ? { sessionQueues: sanitizeSessionQueues(remoteLive.sessionQueues) }
              : {}),
            ...(Array.isArray(remoteLive.work?.approvals)
              ? {
                work: {
                  ...remoteLive.work,
                  approvals: remoteLive.work.approvals.map(({ alwaysAllow: _aa, ...entry }) => entry),
                },
              }
              : {}),
          }
          : answer.value
        if (body.since === state.revision && (body.models === undefined || body.models === ch.modelsKey())) {
          if (body.live === answer.key) return { revision: state.revision, unchanged: true, liveKey: answer.key }
          return { revision: state.revision, unchanged: true, liveKey: answer.key, ...liveValue }
        }
        // A phone asks for photos by reference and fetches each once (`avatar`).
        const out = { ...ch.view(), liveKey: answer.key, ...liveValue }
        return body.avatars === 'ref' ? rt.slimAvatars(out) : out
      },
    },
  }
}

export function modelRoutes(rt, ch) {
  return {
    models: {
      readOnly: true,
      handler: async () => {
        await rt.catalog({ fresh: true })
        return { modelsKey: ch.modelsKey() }
      },
    },
    // The Agent presets this profile serves, for the Bot settings picker. A broken
    // one stays listed with its reason, and so does one whose composition would
    // replace the Bot's own prompt, so the picker shows it as unusable.
    presets: {
      readOnly: true,
      handler: async () => await rt.agentPresetCatalog(),
    },
    efforts: {
      readOnly: true,
      handler: async ({ body }) => await rt.reasoningOf(String(body.ref ?? '')) ?? { efforts: [] },
    },
    // A Turn's exact thinking time, from the timed stream in its events; `ms`
    // omitted when the stream carries no reasoning records.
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
  }
}

export function prefsRoutes(rt, ch) {
  const { state } = rt
  return {
    'set-prefs': {
      handler: async ({ body, remote, requests }) => {
        await rt.load()
        await ch.setPrefs(body, requests, { remote })
        return state.prefs
      },
    },
  }
}

export function chatgptRoutes(rt) {
  return {
    chatgpt: {
      readOnly: true,
      handler: async () => await rt.chatgpt(),
    },
    'chatgpt-sign-in': {
      handler: async ({ body }) => await rt.chatgptSignIn(body),
    },
    'chatgpt-cancel': {
      handler: async () => await rt.chatgptCancel(),
    },
    'chatgpt-sign-out': {
      handler: async () => await rt.chatgptSignOut(),
    },
    'chatgpt-models': {
      handler: async () => await rt.chatgptModels(),
    },
  }
}
