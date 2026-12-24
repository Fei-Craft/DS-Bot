// Compatibility facades for the DSH native client services that `dsh.client` plugins
// expect but the standalone desktop shell does not mount directly: uiConversation,
// uiWorkspace and configForms. Read/mount surfaces are complete enough for plugins to
// render and register; mutations that would fork/rewrite DS Bot's own team state stay
// explicitly bounded instead of silently racing the app's session/settings stores.
import { createSource, deepEqual } from '../../../ds-bot/src/client/sources.js'
import { call as hostCall } from '../../../ds-bot/src/client/api.js'
import {
  engineCaches,
  subscribeEngineSettings,
  syncEngineSettingsView,
  updateEngineSettingsNamespace,
} from './engine-settings/state.js'
import { makeRemoteError } from './dsh-client-remote.js'

function unsupported(action) {
  const error = new Error(`uiWorkspace.${action} is not available in DS Bot desktop`)
  error.code = 'DSBOT_UNSUPPORTED'
  return Promise.reject(error)
}

function createDefinitionRegistry() {
  const definitions = new Map()
  const listeners = new Set()
  let cache = Object.freeze([])
  const notify = () => {
    cache = Object.freeze(Array.from(definitions.values()))
    for (const listener of Array.from(listeners)) {
      try { listener() } catch { /* listener isolation */ }
    }
  }
  return {
    register(key, definition, duplicateMessage) {
      if (typeof key !== 'string' || key === '') throw new TypeError('Conversation definition requires a non-empty key')
      if (definitions.has(key)) throw new Error(duplicateMessage ?? `Conversation definition "${key}" is already registered`)
      definitions.set(key, definition)
      notify()
      let active = true
      return () => {
        if (!active) return
        active = false
        if (definitions.get(key) !== definition) return
        definitions.delete(key)
        notify()
      }
    },
    entries: () => cache,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    get(key) { return definitions.get(key) },
    has(key) { return definitions.has(key) },
  }
}

function createConversationBinding(views) {
  const activeTargets = new Set()
  const viewSnapshots = new Map()
  const viewStore = Object.freeze({
    get(target) {
      const definition = views.get(target)
      if (!definition) {
        viewSnapshots.delete(target)
        return undefined
      }
      if (!viewSnapshots.has(target)) {
        try {
          viewSnapshots.set(target, definition.create()?.empty)
        } catch {
          return undefined
        }
      }
      return viewSnapshots.get(target)
    },
    grouped() { return undefined },
  })
  const publish = () => snapshot.set(Object.freeze({
    views: viewStore,
    activeTargets: Object.freeze(new Set(activeTargets)),
  }))
  const snapshot = createSource(Object.freeze({ views: viewStore, activeTargets: Object.freeze(new Set()) }))
  const openTurn = createSource(undefined)
  const targets = new Map()
  const binding = Object.freeze({
    snapshot,
    openTurn,
    activate(name) {
      if (typeof name !== 'string' || name === '' || activeTargets.has(name)) return
      activeTargets.add(name)
      publish()
    },
    target(name) {
      const key = typeof name === 'string' ? name : String(name ?? '')
      let source = targets.get(key)
      if (!source) {
        source = createSource(undefined)
        targets.set(key, source)
      }
      return source
    },
  })
  return {
    binding,
    deactivate(name) {
      if (activeTargets.delete(name)) publish()
    },
    dropView(name) {
      viewSnapshots.delete(name)
      if (activeTargets.delete(name)) publish()
    },
  }
}

/**
 * Desktop `uiConversation` facade: all plugin registries work and bindings are
 * read-only snapshots with the same observable shape, while DS Bot's transcript
 * rendering stays owned by the host (no DSH event stream is fabricated).
 */
export function createDshConversationService({ call = hostCall } = {}) {
  const views = createDefinitionRegistry()
  const events = createDefinitionRegistry()
  const groups = createDefinitionRegistry()
  const interactions = createDefinitionRegistry()
  const userText = createDefinitionRegistry()
  let interactionIds = Object.freeze([])
  interactions.subscribe(() => {
    interactionIds = Object.freeze(interactions.entries().map(item => item.id))
  })
  let userTextRevision = 0
  const userTextListeners = new Set()
  const publishUserText = () => {
    userTextRevision += 1
    for (const listener of Array.from(userTextListeners)) {
      try { listener() } catch { /* listener isolation */ }
    }
  }
  const objectBindings = new WeakMap()
  const stringBindings = new Map()
  const liveBindings = new Set()

  const binding = (source) => {
    let existing
    if (typeof source === 'string') {
      existing = stringBindings.get(source)
      if (!existing) {
        existing = createConversationBinding(views)
        stringBindings.set(source, existing)
        liveBindings.add(existing)
      }
      return existing.binding
    }
    if (source && typeof source === 'object') {
      existing = objectBindings.get(source)
      if (!existing) {
        existing = createConversationBinding(views)
        objectBindings.set(source, existing)
        liveBindings.add(existing)
      }
      return existing.binding
    }
    throw new TypeError('uiConversation.binding requires a session id or binding')
  }

  const imageUrls = new Map()
  const imageInflight = new Map()
  const directImageUrl = (ref) => {
    if (typeof ref.url === 'string' && ref.url !== '') return ref.url
    if (typeof ref.image === 'string' && ref.image !== '') return ref.image
    return undefined
  }
  const imageKey = (sessionId, ref) => {
    if (typeof ref.attachmentId === 'string' && ref.attachmentId !== '') {
      return `attachment:${String(sessionId ?? '')}:${ref.attachmentId}`
    }
    if (typeof ref.path === 'string' && ref.path !== '') {
      return `path:${String(sessionId ?? '')}:${typeof ref.botId === 'string' ? ref.botId : ''}:${ref.path}`
    }
    return undefined
  }
  const imageError = (message) => Object.assign(new Error(message), { code: 'DSBOT_IMAGE_UNAVAILABLE' })
  const loadImageUrl = async (sessionId, ref) => {
    if (typeof ref.attachmentId === 'string' && ref.attachmentId !== '') {
      if (typeof sessionId !== 'string' || sessionId === '') throw imageError('uiConversation.imageUrl: attachmentId requires a session id')
      const result = await call('image', { sessionId, attachmentId: ref.attachmentId, preview: true })
      if (typeof result?.mime === 'string' && result.mime !== '' && typeof result?.data === 'string' && result.data !== '') {
        return `data:${result.mime};base64,${result.data}`
      }
      throw imageError(`uiConversation.imageUrl: attachment "${ref.attachmentId}" is not available`)
    }
    if (typeof ref.path === 'string' && ref.path !== '') {
      if (typeof sessionId !== 'string' || sessionId === '') throw imageError('uiConversation.imageUrl: workspace path requires a session id')
      const result = await call('markdown-image', {
        sessionId,
        path: ref.path,
        ...(typeof ref.botId === 'string' && ref.botId !== '' ? { botId: ref.botId } : {}),
      })
      if (typeof result?.mime === 'string' && result.mime !== '' && typeof result?.bytes === 'string' && result.bytes !== '') {
        return `data:${result.mime};base64,${result.bytes}`
      }
      throw imageError(`uiConversation.imageUrl: workspace image "${ref.path}" is not available`)
    }
    throw Object.assign(imageError('uiConversation.imageUrl: unsupported image reference'), { code: 'DSBOT_UNSUPPORTED' })
  }
  const imageUrl = (sessionId, attachment) => {
    const ref = attachment && typeof attachment === 'object' ? attachment : {}
    const direct = directImageUrl(ref)
    if (direct !== undefined) return Promise.resolve(direct)
    const key = imageKey(sessionId, ref)
    if (key === undefined) return Promise.reject(Object.assign(imageError('uiConversation.imageUrl: unsupported image reference'), { code: 'DSBOT_UNSUPPORTED' }))
    if (imageUrls.has(key)) return Promise.resolve(imageUrls.get(key))
    if (imageInflight.has(key)) return imageInflight.get(key)
    const request = Promise.resolve().then(() => loadImageUrl(sessionId, ref)).then((url) => {
      imageUrls.set(key, url)
      imageInflight.delete(key)
      return url
    }, (error) => {
      imageInflight.delete(key)
      throw error
    })
    imageInflight.set(key, request)
    return request
  }
  const peekImageUrl = (sessionId, attachment) => {
    const ref = attachment && typeof attachment === 'object' ? attachment : {}
    const direct = directImageUrl(ref)
    if (direct !== undefined) return direct
    const key = imageKey(sessionId, ref)
    return key === undefined ? undefined : imageUrls.get(key)
  }

  return Object.freeze({
    views: Object.freeze({
      ...views,
      register(definition) {
        if (!definition || typeof definition !== 'object') throw new TypeError('Conversation view definition must be an object')
        const key = typeof definition.target === 'string' && definition.target !== ''
          ? definition.target
          : definition.id
        if (typeof definition.create !== 'function') throw new TypeError('Conversation view definition requires create()')
        const dispose = views.register(key, definition, `Conversation view target "${key}" is already registered`)
        let active = true
        return () => {
          if (!active) return
          active = false
          dispose()
          for (const record of liveBindings) record.dropView(key)
        }
      },
    }),
    events: Object.freeze({
      ...events,
      register(definition) {
        if (!definition || typeof definition !== 'object') throw new TypeError('Conversation event definition must be an object')
        return events.register(definition.id ?? definition.kind, definition)
      },
      registerFallback(input) {
        if (!input || typeof input !== 'object') throw new TypeError('Conversation fallback definition must be an object')
        return events.register('__fallback__', input, 'Conversation fallback is already registered')
      },
      fallbackEntry() { return events.get('__fallback__') },
      forEvent() { return new Set() },
    }),
    groups: Object.freeze({
      ...groups,
      register(definition) {
        if (!definition || typeof definition !== 'object') throw new TypeError('Conversation group definition must be an object')
        return groups.register(definition.target ?? definition.kind, definition)
      },
      forTarget(target) { return groups.get(target) },
    }),
    userText: Object.freeze({
      register(rule) {
        if (!rule || typeof rule !== 'object') throw new TypeError('User text rule must be an object')
        if (typeof rule.id !== 'string' || rule.id === '' || rule.id === 'text') {
          throw new TypeError('User text rule requires a non-empty id other than "text"')
        }
        if (typeof rule.order !== 'number' || !Number.isFinite(rule.order)) {
          throw new TypeError(`User text rule "${rule.id}" requires a finite order`)
        }
        if (typeof rule.match !== 'function') throw new TypeError(`User text rule "${rule.id}" requires match()`)
        const dispose = userText.register(rule.id, rule, `User text rule "${rule.id}" is already registered`)
        publishUserText()
        let active = true
        return () => {
          if (!active) return
          active = false
          dispose()
          publishUserText()
        }
      },
      entries: userText.entries,
      subscribe(listener) {
        if (typeof listener !== 'function') return () => {}
        userTextListeners.add(listener)
        return () => { userTextListeners.delete(listener) }
      },
      getSnapshot: () => userTextRevision,
      createEvaluator() {
        const rules = userText.entries()
          .slice()
          .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
        const textNode = (text, start, end) => Object.freeze({
          id: 'text', start, end, data: Object.freeze({ text: text.slice(start, end) }),
        })
        return (input) => {
          const text = typeof input?.text === 'string' ? input.text : ''
          if (text === '') return Object.freeze([])
          const facts = input?.facts && typeof input.facts === 'object' ? input.facts : {}
          const context = Object.freeze({ read: key => facts[key] })
          const nodes = []
          let cursor = 0
          while (cursor < text.length) {
            let winner
            for (const rule of rules) {
              const node = rule.match(text, cursor, context)
              if (!node || !Number.isInteger(node.start) || !Number.isInteger(node.end)) continue
              if (node.start < cursor || node.end <= node.start || node.end > text.length) continue
              if (winner === undefined || node.start < winner.start) winner = node
            }
            if (winner === undefined) {
              nodes.push(textNode(text, cursor, text.length))
              break
            }
            if (cursor < winner.start) nodes.push(textNode(text, cursor, winner.start))
            nodes.push(Object.freeze({ ...winner }))
            cursor = winner.end
          }
          return Object.freeze(nodes)
        }
      },
    }),
    interactions: Object.freeze({
      ...interactions,
      register(definition) {
        if (!definition || typeof definition !== 'object') throw new TypeError('Text interaction definition must be an object')
        return interactions.register(definition.id, definition)
      },
      dispatch() { return null },
      getSnapshot: () => interactionIds,
    }),
    binding,
    imageUrl,
    peekImageUrl,
    seedImageUrl(sessionId, attachment, url) {
      if (typeof url !== 'string' || url === '') return false
      const key = imageKey(sessionId, attachment && typeof attachment === 'object' ? attachment : {})
      if (key === undefined) return false
      imageUrls.set(key, url)
      return true
    },
    inspectSystemPrompt(previous) { return previous },
    inspectRequestPrompt() { return undefined },
  })
}

/**
 * Desktop `uiWorkspace` facade. Navigation maps onto DS Bot's own session opener
 * (so Bot chats and DSH Agent sessions both follow the app's selection model);
 * DSH-only fork/archive/pin/directory mutations are refused with a clear error.
 */
export function createDshWorkspaceService({ openSession, sessions, roster } = {}) {
  const validatesTargets = Boolean(sessions || roster)
  const isKnownSession = (id) => {
    const sessionSnapshot = sessions?.getSnapshot?.()
    if (sessionSnapshot?.byId?.[id] || sessionSnapshot?.ids?.includes?.(id)) return true
    const rosterSnapshot = roster?.getSnapshot?.()
    return Boolean(
      rosterSnapshot?.byId?.[id]
      || rosterSnapshot?.roomsById?.[id]
      || rosterSnapshot?.agentsById?.[id]
      || rosterSnapshot?.agentOf?.[id],
    )
  }
  const workspace = {
    openSession(target) {
      if (target && typeof target === 'object'
        && (target.childSessionId !== undefined || target.parentSessionId !== undefined || target.kind === 'subagent')) {
        throw Object.assign(new Error('uiWorkspace.openSession: subagent conversation targets are not available in DS Bot desktop'), { code: 'DSBOT_UNSUPPORTED' })
      }
      const id = typeof target === 'string'
        ? target
        : (target && typeof target === 'object'
          ? (target.sessionId ?? target.id ?? target.key ?? null)
          : null)
      if (typeof id !== 'string' || id === '') return
      if (validatesTargets && !isKnownSession(id)) {
        throw Object.assign(new Error(`uiWorkspace.openSession: unknown session "${id}"`), { code: 'DSBOT_UNKNOWN_SESSION' })
      }
      if (typeof openSession === 'function') {
        openSession(id)
        return
      }
    },
    openWorkspace() { return unsupported('openWorkspace') },
    forkSession() { return unsupported('forkSession') },
    connectWorkspace() { return unsupported('connectWorkspace') },
    startSession() { return unsupported('startSession') },
    archiveSession() { return unsupported('archiveSession') },
    unarchiveSession() { return unsupported('unarchiveSession') },
    pinSession() { return unsupported('pinSession') },
    unpinSession() { return unsupported('unpinSession') },
    pickDirectory() { return unsupported('pickDirectory') },
    listDirectory() { return unsupported('listDirectory') },
    createDirectory() { return unsupported('createDirectory') },
    whenAccess(_workspaceId, _action, callback) {
      if (typeof callback !== 'function') return () => {}
      const effect = callback()
      if (typeof effect === 'function') {
        let active = true
        return () => {
          if (!active) return
          active = false
          effect()
        }
      }
      if (effect && typeof effect[Symbol.iterator] === 'function') {
        const disposers = [...effect].filter(item => typeof item === 'function')
        let active = true
        return () => {
          if (!active) return
          active = false
          while (disposers.length > 0) {
            try { disposers.pop()() } catch { /* effect teardown isolation */ }
          }
        }
      }
      return () => {}
    },
  }
  return Object.freeze(workspace)
}

function normalizeSettingsView(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  return Object.freeze({
    namespaces: Object.freeze(Array.isArray(value.namespaces)
      ? value.namespaces.filter(item => item && typeof item.ns === 'string').map(item => Object.freeze({ ...item }))
      : []),
    writable: value.writable === true,
    hasDocument: value.hasDocument === true,
  })
}

async function unwrapSettings(call) {
  const result = await call()
  if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
    if (result.ok) return result.value
    throw makeRemoteError(result.error)
  }
  return result
}

function isWriteRefusal(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  return code === 'settings/conflict'
    || code === 'settings/rejected'
    || code === 'bot/stale'
    || code === 'bot/read-only'
    || code === 'bot/refused'
    || code === 'bot/invalid'
    || code === 'bot/not-found'
    || code === 'bot/forbidden'
}

function hasNestedPath(value, path) {
  let current = value
  for (const segment of path) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment)) return false
    current = current[segment]
  }
  return true
}

function dropsConfiguredSecret(ops, secrets) {
  if (!Array.isArray(secrets) || secrets.length === 0) return false
  for (const op of ops) {
    if (op?.op !== 'set' || !Array.isArray(op.path)) continue
    for (const secret of secrets) {
      if (secret?.set !== true || !Array.isArray(secret.path) || secret.path.length <= op.path.length) continue
      if (!op.path.every((segment, index) => secret.path[index] === segment)) continue
      if (!hasNestedPath(op.value, secret.path.slice(op.path.length))) return true
    }
  }
  return false
}

function createSettingsMirror(settings, { onView } = {}) {
  let snapshot = Object.freeze({ status: 'idle', view: undefined, error: null })
  const listeners = new Set()
  let inFlight
  let rerun = false
  let generation = 0
  let retryTimer
  let retryAttempts = 0

  const clearRetry = () => {
    if (retryTimer === undefined) return
    clearTimeout(retryTimer)
    retryTimer = undefined
  }
  const scheduleRetry = () => {
    if (retryTimer !== undefined || retryAttempts >= 5) return
    const delay = Math.min(30000, 1000 * 2 ** retryAttempts)
    retryAttempts += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void load()
    }, delay)
    retryTimer.unref?.()
  }

  const publish = (next) => {
    if (deepEqual(snapshot, next)) return
    snapshot = Object.freeze(next)
    for (const listener of Array.from(listeners)) {
      try { listener() } catch { /* listener isolation */ }
    }
  }

  async function read() {
    if (!settings || typeof settings.describe !== 'function') {
      throw new Error('DSH settings RPC is unavailable')
    }
    const started = generation
    const raw = await unwrapSettings(() => settings.describe())
    if (started !== generation) {
      rerun = true
      return
    }
    const view = normalizeSettingsView(raw)
    retryAttempts = 0
    publish({ status: 'ready', view, error: null })
    onView?.(view)
  }

  function load() {
    if (inFlight) {
      rerun = true
      return inFlight
    }
    clearRetry()
    const run = Promise.resolve().then(async () => {
      if (snapshot.view === undefined) publish({ status: 'loading', view: undefined, error: null })
      try {
        do {
          rerun = false
          await read()
        } while (rerun)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        publish({ status: snapshot.view === undefined ? 'idle' : 'ready', view: snapshot.view, error: message })
        scheduleRetry()
      } finally {
        inFlight = undefined
      }
    })
    inFlight = run
    return run
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    ensure() {
      if (inFlight) return inFlight
      if (snapshot.status === 'idle') return load()
      return Promise.resolve()
    },
    load,
    acceptView(rawView) {
      generation += 1
      if (inFlight !== undefined) rerun = true
      if (typeof rawView?.ns !== 'string') return false
      if (!snapshot.view) return false
      const view = Object.freeze({ ...rawView })
      const namespaces = snapshot.view.namespaces.some(row => row.ns === view.ns)
        ? snapshot.view.namespaces.map(row => row.ns === view.ns ? view : row)
        : [...snapshot.view.namespaces, view]
      publish({
        status: 'ready',
        view: Object.freeze({ ...snapshot.view, namespaces: Object.freeze(namespaces) }),
        error: null,
      })
      return true
    },
    hydrateView(view) {
      if (!view || deepEqual(snapshot.view, view)) return false
      generation += 1
      if (inFlight !== undefined) rerun = true
      publish({ status: 'ready', view, error: null })
      return true
    },
  }
}

function createConfigForm(mirror, settings, namespace, onAccepted) {
  const store = createSource(Object.freeze({
    status: 'loading',
    value: undefined,
    base: undefined,
    user: undefined,
    revision: undefined,
    writable: false,
  }))
  let off = mirror.subscribe(derive)
  let tail = Promise.resolve()
  let writeGeneration = 0
  let pendingRevision
  let disposed = false

  function derive() {
    if (disposed) return
    const mirrored = mirror.getSnapshot()
    if (!mirrored.view) {
      if (mirrored.error) {
        const failed = Object.freeze({
          status: 'unavailable',
          value: undefined,
          base: undefined,
          user: undefined,
          revision: undefined,
          writable: false,
          error: mirrored.error,
        })
        if (!deepEqual(store.getSnapshot(), failed)) store.set(failed)
      } else if (mirrored.status === 'loading') {
        const loading = Object.freeze({
          status: 'loading',
          value: undefined,
          base: undefined,
          user: undefined,
          revision: undefined,
          writable: false,
        })
        if (!deepEqual(store.getSnapshot(), loading)) store.set(loading)
      }
      return
    }
    const writable = mirrored.view.writable
    const view = mirrored.view.namespaces.find(row => row.ns === namespace)
    const secrets = view !== undefined && Array.isArray(view.secrets)
      ? Object.freeze(view.secrets.map(secret => Object.freeze({
        ...secret,
        path: Object.freeze(Array.isArray(secret?.path) ? [...secret.path] : []),
      })))
      : Object.freeze([])
    const next = view !== undefined
      ? Object.freeze({
        status: 'ready',
        value: view.value,
        base: view.base,
        user: view.user,
        revision: view.revision,
        writable,
        secrets,
      })
      : Object.freeze({
        status: 'unavailable',
        value: undefined,
        base: undefined,
        user: undefined,
        revision: undefined,
        writable,
        secrets,
      })
    if (!deepEqual(store.getSnapshot(), next)) store.set(next)
  }

  derive()
  void mirror.ensure().catch(() => {})

  function enqueue(operation) {
    if (disposed) return Promise.resolve(false)
    const task = tail.then(async () => {
      if (disposed) return false
      return await operation()
    })
    tail = task.then(() => {}, () => {})
    return task
  }

  async function recover() {
    if (disposed) return
    pendingRevision = undefined
    await mirror.load().catch(() => {})
  }

  function mutate(ops, expectedRevision) {
    if (disposed) return Promise.resolve(false)
    let ownedOps
    try {
      ownedOps = JSON.parse(JSON.stringify(Array.isArray(ops) ? ops : []))
    } catch (error) {
      return Promise.reject(error)
    }
    if (dropsConfiguredSecret(ownedOps, store.getSnapshot().secrets)) return Promise.resolve(false)
    const generation = ++writeGeneration
    return enqueue(async () => {
      await mirror.ensure().catch(() => {})
      if (!settings || typeof settings.mutate !== 'function') {
        throw new Error('DSH settings RPC is unavailable')
      }
      const revision = expectedRevision ?? pendingRevision ?? store.getSnapshot().revision
      let response
      try {
        response = await unwrapSettings(() => settings.mutate(namespace, ownedOps, revision))
      } catch (error) {
        await recover()
        if (isWriteRefusal(error)) {
          return false
        }
        throw error
      }
      if (!response || typeof response !== 'object' || typeof response.ns !== 'string') {
        await recover()
        return false
      }
      mirror.acceptView(response)
      onAccepted?.(response)
      if (disposed) return true
      if (generation === writeGeneration) {
        pendingRevision = undefined
      } else {
        pendingRevision = response.revision
      }
      return true
    })
  }

  return Object.freeze({
    getSnapshot: store.getSnapshot,
    subscribe(listener) {
      const stop = store.subscribe(listener)
      const snapshot = store.getSnapshot()
      if (snapshot.status === 'loading' || (snapshot.status === 'unavailable' && snapshot.error)) {
        void mirror.ensure().catch(() => {})
      }
      return stop
    },
    retry() {
      return disposed ? Promise.resolve() : mirror.load()
    },
    mutate,
    set(field, value) {
      if (typeof field !== 'string' || field === '') return Promise.resolve(false)
      return mutate([{ op: 'set', path: [field], value }])
    },
    unset(field) {
      if (typeof field !== 'string' || field === '') return Promise.resolve(false)
      return mutate([{ op: 'unset', path: [field] }])
    },
    async dispose() {
      if (disposed) return
      disposed = true
      writeGeneration += 1
      off?.()
      off = undefined
      await tail
    },
  })
}

/**
 * Desktop `configForms` facade backed by DS Bot's existing engine-settings host
 * endpoints (`api/bot` → `engine-settings-list` / `engine-settings-mutate`).
 * Those endpoints wrap the same DSH Host settings service as the Engine settings
 * page, so reads and writes stay ordered and revision-checked with that page
 * instead of opening a second settings gateway.
 */
export function createDshConfigFormsService({ settings, call = hostCall } = {}) {
  const hostBacked = !settings
  const namespace = settings ?? {
    async describe() {
      const result = await call('engine-settings-list')
      if (!result || result.available === false) return { writable: false, hasDocument: false, namespaces: [] }
      return {
        writable: result.writable === true,
        hasDocument: typeof result.documentPath === 'string' && result.documentPath !== '',
        namespaces: Array.isArray(result.namespaces) ? result.namespaces : [],
      }
    },
    mutate: (ns, ops, expectedRevision) => call('engine-settings-mutate', { ns, ops, expectedRevision }),
  }
  const mirror = createSettingsMirror(namespace, hostBacked ? { onView: view => syncEngineSettingsView(view) } : {})
  if (hostBacked) {
    subscribeEngineSettings((cached) => {
      if (!cached || !Array.isArray(cached.namespaces)) return
      mirror.hydrateView(normalizeSettingsView({
        namespaces: cached.namespaces,
        writable: cached.writable === true,
        hasDocument: typeof cached.documentPath === 'string' ? cached.documentPath !== '' : cached.hasDocument === true,
      }))
    })
  }

  const describe = () => Object.freeze({
    getSnapshot: mirror.getSnapshot,
    subscribe: mirror.subscribe,
    ensure: () => mirror.ensure(),
  })

  function get(entryId) {
    if (typeof entryId !== 'string' || entryId === '') throw new TypeError('configForms.get requires a namespace id')
    return createConfigForm(mirror, namespace, entryId, hostBacked ? updateEngineSettingsNamespace : undefined)
  }

  function whileServed(namespaces, register) {
    if (!Array.isArray(namespaces) || typeof register !== 'function') return () => {}
    let active = true
    let started = false
    let cleanup = () => {}
    const stop = () => {
      if (!started) return
      started = false
      const off = cleanup
      cleanup = () => {}
      try { off?.() } catch { /* registration cleanup isolation */ }
    }
    const sync = () => {
      if (!active) return
      const served = new Set((mirror.getSnapshot().view?.namespaces ?? []).map(row => row.ns))
      const watched = namespaces.some(item => served.has(item))
      if (watched && !started) {
        started = true
        try {
          const effect = register(served)
          cleanup = typeof effect === 'function' ? effect : () => {}
        } catch (error) {
          started = false
          throw error
        }
      } else if (!watched && started) {
        stop()
      }
    }
    const unsubscribe = mirror.subscribe(sync)
    void mirror.ensure().catch(() => {})
    sync()
    return () => {
      if (!active) return
      active = false
      unsubscribe()
      stop()
    }
  }

  let developerForm
  const developerFormOf = () => {
    developerForm ??= get('ui-settings')
    return developerForm
  }
  const developerTools = Object.freeze({
    enabled: Object.freeze({
      getSnapshot() {
        const snapshot = developerFormOf().getSnapshot()
        return snapshot.status === 'ready' && typeof snapshot.value?.enabled === 'boolean'
          ? snapshot.value.enabled
          : undefined
      },
      subscribe(listener) {
        let previous = developerTools.enabled.getSnapshot()
        return developerFormOf().subscribe(() => {
          const next = developerTools.enabled.getSnapshot()
          if (next === previous) return
          previous = next
          listener()
        })
      },
    }),
    async setEnabled(enabled) {
      if (!await developerFormOf().set('enabled', Boolean(enabled))) {
        throw new Error('Developer tools preference was not saved')
      }
    },
  })

  return Object.freeze({ describe, get, whileServed, developerTools })
}

/** Build all three DSH compat facades from one set of host inputs. */
export function createDshCompatServices({ settings, call, openSession, sessions, roster } = {}) {
  return Object.freeze({
    uiConversation: createDshConversationService(),
    uiWorkspace: createDshWorkspaceService({ openSession, sessions, roster }),
    configForms: createDshConfigFormsService({ settings, call }),
  })
}
