// Compatibility facades for the DSH native client services that `dsh.client` plugins
// expect but the standalone desktop shell does not mount directly: uiConversation,
// uiWorkspace and configForms. Read/mount surfaces are complete enough for plugins to
// render and register; mutations that would fork/rewrite DS Bot's own team state stay
// explicitly bounded instead of silently racing the app's session/settings stores.
import { createSource, deepEqual } from '../../../ds-bot/src/client/sources.js'
import { call as hostCall } from '../../../ds-bot/src/client/api.js'
import {
  beginEngineSettingsList,
  engineCaches,
  subscribeEngineSettings,
  syncEngineSettingsView,
  updateEngineSettingsNamespace,
} from './engine-settings/state.js'
import { makeRemoteError } from './dsh-client-remote.js'

const MAX_CONVERSATION_BINDINGS = 64
const MAX_IMAGE_CACHE_ENTRIES = 32
const MAX_IMAGE_CACHE_CHARS = 8 * 1024 * 1024
const DEFAULT_SETTINGS_REFRESH_MS = 5000
const MAX_SETTINGS_READ_PASSES = 8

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

function createConversationBinding(views, onStateChange) {
  const activeTargets = new Set()
  const viewSnapshots = new Map()
  let subscriptions = 0
  const observable = (initial) => {
    const source = createSource(initial)
    return {
      getSnapshot: source.getSnapshot,
      set: source.set,
      setBatched: source.setBatched,
      subscribe(listener) {
        subscriptions += 1
        onStateChange?.()
        const stop = source.subscribe(listener)
        let active = true
        return () => {
          if (!active) return
          active = false
          subscriptions -= 1
          stop()
          onStateChange?.()
        }
      },
    }
  }
  const viewStore = Object.freeze({
    get(target) {
      const definition = views.get(target)
      if (!definition) {
        if (viewSnapshots.delete(target)) onStateChange?.()
        return undefined
      }
      if (!viewSnapshots.has(target)) {
        try {
          viewSnapshots.set(target, definition.create()?.empty)
          onStateChange?.()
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
  const snapshot = observable(Object.freeze({ views: viewStore, activeTargets: Object.freeze(new Set()) }))
  const openTurn = observable(undefined)
  const targets = new Map()
  const binding = Object.freeze({
    snapshot,
    openTurn,
    activate(name) {
      if (typeof name !== 'string' || name === '' || activeTargets.has(name)) return
      activeTargets.add(name)
      publish()
      onStateChange?.()
    },
    target(name) {
      const key = typeof name === 'string' ? name : String(name ?? '')
      let source = targets.get(key)
      if (!source) {
        source = observable(undefined)
        targets.set(key, source)
        onStateChange?.()
      }
      return source
    },
  })
  return {
    binding,
    deactivate(name) {
      if (activeTargets.delete(name)) {
        publish()
        onStateChange?.()
      }
    },
    dropView(name) {
      const droppedSnapshot = viewSnapshots.delete(name)
      const droppedActive = activeTargets.delete(name)
      if (droppedActive) publish()
      if (droppedSnapshot || droppedActive) onStateChange?.()
    },
    hasState() {
      return activeTargets.size > 0 || targets.size > 0 || viewSnapshots.size > 0 || subscriptions > 0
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
  // Object bindings live as long as their source object. String-id bindings are
  // kept in an LRU that only evicts dormant records; any binding that gained
  // active targets, target sources, view snapshots or subscribers stays stable.
  const objectBindings = new WeakMap()
  const stringBindings = new Map()
  const trackedRecords = new Set()
  const syncTracked = (record) => {
    if (record.hasState()) trackedRecords.add(record)
    else trackedRecords.delete(record)
  }
  const createRecord = () => {
    let record
    record = createConversationBinding(views, () => syncTracked(record))
    return record
  }
  const trimDormantStringBindings = (keep) => {
    while (stringBindings.size > MAX_CONVERSATION_BINDINGS) {
      let victim
      for (const [key, entry] of stringBindings) {
        if (entry.record === keep) continue
        if (!entry.record.hasState()) {
          victim = key
          break
        }
      }
      if (victim === undefined) break
      stringBindings.delete(victim)
    }
  }

  const binding = (source) => {
    if (typeof source !== 'string' && (!source || typeof source !== 'object')) {
      throw new TypeError('uiConversation.binding requires a session id or binding')
    }
    if (typeof source === 'object') {
      let existing = objectBindings.get(source)
      if (!existing) {
        existing = { record: createRecord() }
        objectBindings.set(source, existing)
      }
      return existing.record.binding
    }
    let existing = stringBindings.get(source)
    if (existing) {
      stringBindings.delete(source)
      stringBindings.set(source, existing)
      return existing.record.binding
    }
    existing = { record: createRecord() }
    stringBindings.set(source, existing)
    trimDormantStringBindings(existing.record)
    return existing.record.binding
  }

  const imageUrls = new Map()
  const imageInflight = new Map()
  let imageCacheChars = 0
  const touchImage = (key) => {
    const entry = imageUrls.get(key)
    if (!entry) return undefined
    imageUrls.delete(key)
    imageUrls.set(key, entry)
    return entry
  }
  const deleteImage = (key) => {
    const entry = imageUrls.get(key)
    if (!entry) return
    imageUrls.delete(key)
    imageCacheChars -= entry.url.length
  }
  const cacheImage = (key, url, rev) => {
    if (typeof url !== 'string' || url === '') return
    deleteImage(key)
    // One huge data URL is returned to its caller but never pinned in memory.
    if (url.length > MAX_IMAGE_CACHE_CHARS) return
    const entry = Object.freeze({ url, ...(typeof rev === 'string' && rev !== '' ? { rev } : {}) })
    imageUrls.set(key, entry)
    imageCacheChars += url.length
    while (imageUrls.size > MAX_IMAGE_CACHE_ENTRIES || imageCacheChars > MAX_IMAGE_CACHE_CHARS) {
      const oldest = imageUrls.keys().next().value
      if (oldest === undefined) break
      deleteImage(oldest)
    }
  }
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
  const loadImageUrl = async (sessionId, ref, cachedPath) => {
    if (typeof ref.attachmentId === 'string' && ref.attachmentId !== '') {
      if (typeof sessionId !== 'string' || sessionId === '') throw imageError('uiConversation.imageUrl: attachmentId requires a session id')
      const result = await call('image', { sessionId, attachmentId: ref.attachmentId, preview: true })
      if (typeof result?.mime === 'string' && result.mime !== '' && typeof result?.data === 'string' && result.data !== '') {
        return { url: `data:${result.mime};base64,${result.data}` }
      }
      throw imageError(`uiConversation.imageUrl: attachment "${ref.attachmentId}" is not available`)
    }
    if (typeof ref.path === 'string' && ref.path !== '') {
      if (typeof sessionId !== 'string' || sessionId === '') throw imageError('uiConversation.imageUrl: workspace path requires a session id')
      const knownRev = cachedPath?.rev
      const result = await call('markdown-image', {
        sessionId,
        path: ref.path,
        ...(typeof ref.botId === 'string' && ref.botId !== '' ? { botId: ref.botId } : {}),
        ...(knownRev ? { knownRev } : {}),
      })
      if (result?.unchanged === true && cachedPath?.url) {
        return { url: cachedPath.url, rev: typeof result.rev === 'string' ? result.rev : knownRev }
      }
      if (typeof result?.mime === 'string' && result.mime !== '' && typeof result?.bytes === 'string' && result.bytes !== '') {
        return {
          url: `data:${result.mime};base64,${result.bytes}`,
          ...(typeof result.rev === 'string' && result.rev !== '' ? { rev: result.rev } : {}),
        }
      }
      throw imageError(`uiConversation.imageUrl: workspace image "${ref.path}" is not available`)
    }
    throw Object.assign(imageError('uiConversation.imageUrl: unsupported image reference'), { code: 'DSBOT_UNSUPPORTED' })
  }
  const revalidatesImage = ref => !(typeof ref.attachmentId === 'string' && ref.attachmentId !== '')
    && typeof ref.path === 'string' && ref.path !== ''
  const imageUrl = (sessionId, attachment) => {
    const ref = attachment && typeof attachment === 'object' ? attachment : {}
    const direct = directImageUrl(ref)
    if (direct !== undefined) return Promise.resolve(direct)
    const key = imageKey(sessionId, ref)
    if (key === undefined) return Promise.reject(Object.assign(imageError('uiConversation.imageUrl: unsupported image reference'), { code: 'DSBOT_UNSUPPORTED' }))
    const revalidate = revalidatesImage(ref)
    if (!revalidate) {
      const cached = touchImage(key)
      if (cached) return Promise.resolve(cached.url)
    }
    const pending = imageInflight.get(key)
    if (pending) return pending
    const request = Promise.resolve()
      .then(() => loadImageUrl(sessionId, ref, revalidate ? touchImage(key) : undefined))
      .then((loaded) => {
        if (typeof loaded?.url !== 'string' || loaded.url === '') {
          throw imageError('uiConversation.imageUrl: image response was empty')
        }
        cacheImage(key, loaded.url, loaded.rev)
        return loaded.url
      })
    const tracked = request.finally(() => {
      if (imageInflight.get(key) === tracked) imageInflight.delete(key)
    })
    // Avoid an unhandled rejection from the intermediate finally chain; callers await `tracked`.
    request.catch(() => {})
    imageInflight.set(key, tracked)
    return tracked
  }
  const peekImageUrl = (sessionId, attachment) => {
    const ref = attachment && typeof attachment === 'object' ? attachment : {}
    const direct = directImageUrl(ref)
    if (direct !== undefined) return direct
    const key = imageKey(sessionId, ref)
    return key === undefined ? undefined : imageUrls.get(key)?.url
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
          for (const record of Array.from(trackedRecords)) record.dropView(key)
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
      cacheImage(key, url)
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
  const owns = (collection, id) => collection !== null
    && typeof collection === 'object'
    && Object.hasOwn(collection, id)
  const isKnownSession = (id) => {
    const sessionSnapshot = sessions?.getSnapshot?.()
    if (owns(sessionSnapshot?.byId, id)) return true
    if (Array.isArray(sessionSnapshot?.ids) && sessionSnapshot.ids.includes(id)) return true
    const rosterSnapshot = roster?.getSnapshot?.()
    return owns(rosterSnapshot?.byId, id)
      || owns(rosterSnapshot?.roomsById, id)
      || owns(rosterSnapshot?.agentsById, id)
      || owns(rosterSnapshot?.agentOf, id)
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
  const documentPath = typeof value.documentPath === 'string' && value.documentPath !== ''
    ? value.documentPath
    : undefined
  return Object.freeze({
    namespaces: Object.freeze(Array.isArray(value.namespaces)
      ? value.namespaces.filter(item => item && typeof item.ns === 'string').map(item => Object.freeze({ ...item }))
      : []),
    writable: value.writable === true,
    hasDocument: value.hasDocument === true || documentPath !== undefined,
    ...(documentPath === undefined ? {} : { documentPath }),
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
    if (!Array.isArray(op?.path)) continue
    for (const secret of secrets) {
      if (secret?.set !== true || !Array.isArray(secret.path)) continue
      if (op.op === 'unset') {
        // Deleting a configured secret itself or any ancestor object removes it.
        if (op.path.length > 0 && op.path.length <= secret.path.length
          && op.path.every((segment, index) => secret.path[index] === segment)) return true
        continue
      }
      if (op.op !== 'set' || secret.path.length <= op.path.length) continue
      if (!op.path.every((segment, index) => secret.path[index] === segment)) continue
      if (!hasNestedPath(op.value, secret.path.slice(op.path.length))) return true
    }
  }
  return false
}

function createSettingsMirror(settings, { onView, refreshMs = 0, beginRead } = {}) {
  let snapshot = Object.freeze({ status: 'idle', view: undefined, error: null })
  const listeners = new Set()
  let inFlight
  let rerun = false
  let generation = 0
  let retryTimer
  let retryAttempts = 0
  let refreshTimer
  let syncingView = false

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
  const stopRefresh = () => {
    if (refreshTimer === undefined) return
    clearInterval(refreshTimer)
    refreshTimer = undefined
  }
  const startRefresh = () => {
    if (!(refreshMs > 0) || refreshTimer !== undefined) return
    refreshTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      if (inFlight !== undefined || snapshot.status !== 'ready') return
      void load()
    }, refreshMs)
    refreshTimer.unref?.()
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
    const readToken = beginRead?.()
    const raw = await unwrapSettings(() => settings.describe())
    if (started !== generation) {
      rerun = true
      return
    }
    const view = normalizeSettingsView(raw)
    let finalView = view
    if (onView) {
      syncingView = true
      try {
        const synced = onView(view, readToken)
        if (synced) finalView = normalizeSettingsView(synced)
      } finally {
        syncingView = false
      }
    }
    retryAttempts = 0
    publish({ status: 'ready', view: finalView, error: null })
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
        let passes = 0
        do {
          rerun = false
          await read()
          passes += 1
        } while (rerun && passes < MAX_SETTINGS_READ_PASSES)
        if (rerun) {
          rerun = false
          scheduleRetry()
        }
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
      if (listeners.size === 0) startRefresh()
      listeners.add(listener)
      return () => {
        if (!listeners.delete(listener)) return
        if (listeners.size === 0) stopRefresh()
      }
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
      if (syncingView) return false
      if (!view || deepEqual(snapshot.view, view)) return false
      generation += 1
      if (inFlight !== undefined) rerun = true
      publish({ status: 'ready', view, error: null })
      return true
    },
  }
}

function createConfigForm(mirror, settings, namespace, { onAccepted, refreshBeforeWrite = false } = {}) {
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
    const generation = ++writeGeneration
    return enqueue(async () => {
      await mirror.ensure().catch(() => {})
      if (disposed) return false
      // Host-side mutations (Privacy, providers, credentials) bypass engineCaches.
      // Refresh before writing and check redacted secrets only after the namespace
      // (including its `secrets` metadata) is actually available.
      if (refreshBeforeWrite) {
        await mirror.load().catch(() => {})
        pendingRevision = undefined
      }
      if (disposed) return false
      const currentView = mirror.getSnapshot().view
      if (!currentView) return false
      const currentNamespace = currentView.namespaces.find(row => row?.ns === namespace)
      if (!currentNamespace) return false
      const secrets = Array.isArray(currentNamespace.secrets) ? currentNamespace.secrets : []
      if (dropsConfiguredSecret(ownedOps, secrets)) return false
      if (!settings || typeof settings.mutate !== 'function') {
        throw new Error('DSH settings RPC is unavailable')
      }
      const revision = expectedRevision ?? (refreshBeforeWrite && Number.isInteger(currentNamespace.revision)
        ? currentNamespace.revision
        : (pendingRevision ?? store.getSnapshot().revision))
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
export function createDshConfigFormsService({ settings, call = hostCall, refreshMs = DEFAULT_SETTINGS_REFRESH_MS } = {}) {
  const hostBacked = !settings
  const namespace = settings ?? {
    async describe() {
      const result = await call('engine-settings-list')
      if (!result || result.available === false) return { writable: false, hasDocument: false, namespaces: [] }
      const documentPath = typeof result.documentPath === 'string' && result.documentPath !== ''
        ? result.documentPath
        : undefined
      return {
        writable: result.writable === true,
        hasDocument: documentPath !== undefined,
        ...(documentPath === undefined ? {} : { documentPath }),
        namespaces: Array.isArray(result.namespaces) ? result.namespaces : [],
      }
    },
    mutate: (ns, ops, expectedRevision) => call('engine-settings-mutate', { ns, ops, expectedRevision }),
  }
  const mirror = createSettingsMirror(namespace, hostBacked
    ? { onView: (view, token) => syncEngineSettingsView(view, token), refreshMs, beginRead: beginEngineSettingsList }
    : {})
  if (hostBacked) {
    subscribeEngineSettings((cached) => {
      if (!cached || !Array.isArray(cached.namespaces)) return
      const documentPath = typeof cached.documentPath === 'string' && cached.documentPath !== ''
        ? cached.documentPath
        : undefined
      mirror.hydrateView(normalizeSettingsView({
        namespaces: cached.namespaces,
        writable: cached.writable === true,
        hasDocument: documentPath !== undefined || cached.hasDocument === true,
        ...(documentPath === undefined ? {} : { documentPath }),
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
    return createConfigForm(mirror, namespace, entryId, hostBacked
      ? { onAccepted: updateEngineSettingsNamespace, refreshBeforeWrite: true }
      : {})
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
