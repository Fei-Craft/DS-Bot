// Compatibility facades for the DSH native client services that `dsh.client` plugins
// expect but the standalone desktop shell does not mount directly: uiConversation,
// uiWorkspace and configForms. Read/mount surfaces are complete enough for plugins to
// render and register; mutations that would fork/rewrite DS Bot's own team state stay
// explicitly bounded instead of silently racing the app's session/settings stores.
import { createSource, deepEqual } from '../../../ds-bot/src/client/sources.js'
import { call as hostCall } from '../../../ds-bot/src/client/api.js'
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

function sessionKeyOf(source) {
  if (typeof source === 'string') return source
  if (source && typeof source === 'object') {
    if (typeof source.id === 'string') return source.id
    if (typeof source.sessionId === 'string') return source.sessionId
    if (typeof source.key === 'string') return source.key
    const snapshot = source.getSnapshot?.()
    if (snapshot && typeof snapshot.key === 'string') return snapshot.key
    if (snapshot && typeof snapshot.id === 'string') return snapshot.id
  }
  return 'unknown'
}

function createConversationBinding() {
  const activeTargets = new Set()
  const emptyViews = Object.freeze({ get: () => undefined, grouped: () => undefined })
  const snapshot = createSource(Object.freeze({ views: emptyViews, activeTargets: Object.freeze(new Set()) }))
  const openTurn = createSource(undefined)
  const targets = new Map()
  return Object.freeze({
    snapshot,
    openTurn,
    activate(name) {
      if (typeof name !== 'string' || name === '' || activeTargets.has(name)) return
      activeTargets.add(name)
      snapshot.set(Object.freeze({ views: emptyViews, activeTargets: Object.freeze(new Set(activeTargets)) }))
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
}

/**
 * Desktop `uiConversation` facade: all plugin registries work and bindings are
 * read-only snapshots with the same observable shape, while DS Bot's transcript
 * rendering stays owned by the host (no DSH event stream is fabricated).
 */
export function createDshConversationService() {
  const views = createDefinitionRegistry()
  const events = createDefinitionRegistry()
  const groups = createDefinitionRegistry()
  const interactions = createDefinitionRegistry()
  const userText = createDefinitionRegistry()
  const EMPTY_EVENT_ROUTES = new Set()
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
  const bindings = new Map()

  const binding = (source) => {
    const key = sessionKeyOf(source)
    let existing = bindings.get(key)
    if (!existing) {
      existing = createConversationBinding()
      bindings.set(key, existing)
    }
    return existing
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
        return views.register(key, definition, `Conversation view target "${key}" is already registered`)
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
      forEvent() { return EMPTY_EVENT_ROUTES },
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
    imageUrl(sessionId, attachment) {
      const ref = attachment && typeof attachment === 'object' ? attachment : {}
      const url = typeof ref.url === 'string' ? ref.url : (typeof ref.image === 'string' ? ref.image : undefined)
      return Promise.resolve(url)
    },
    peekImageUrl(_sessionId, attachment) {
      const ref = attachment && typeof attachment === 'object' ? attachment : {}
      return typeof ref.url === 'string' ? ref.url : (typeof ref.image === 'string' ? ref.image : undefined)
    },
    seedImageUrl() { return false },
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
  const workspace = {
    openSession(target) {
      const id = typeof target === 'string'
        ? target
        : (target && typeof target === 'object'
          ? (target.childSessionId ?? target.sessionId ?? target.id ?? target.key ?? null)
          : null)
      if (typeof id !== 'string' || id === '') return
      if (typeof openSession === 'function') {
        openSession(id)
        return
      }
      const known = Boolean(
        sessions?.getSnapshot?.()?.byId?.[id]
        || roster?.getSnapshot?.()?.byId?.[id]
        || roster?.getSnapshot?.()?.roomsById?.[id],
      )
      if (!known) return
    },
    openWorkspace() { return unsupported('openWorkspace') },
    forkSession() { return unsupported('forkSession') },
    connectWorkspace() { return unsupported('connectWorkspace') },
    startSession() { return unsupported('startSession') },
    archiveSession() { return unsupported('archiveSession') },
    unarchiveSession() { return unsupported('unarchiveSession') },
    pinSession() { return unsupported('pinSession') },
    unpinSession() { return unsupported('unpinSession') },
    pickDirectory() { return Promise.resolve(null) },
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

function createSettingsMirror(settings) {
  let snapshot = Object.freeze({ status: 'idle', view: undefined, error: null })
  const listeners = new Set()
  let inFlight
  let rerun = false
  let generation = 0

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
    publish({ status: 'ready', view, error: null })
  }

  function load() {
    if (inFlight) {
      rerun = true
      return inFlight
    }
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
      if (!snapshot.view || !rawView || typeof rawView.ns !== 'string') return
      generation += 1
      const view = Object.freeze({ ...rawView })
      const namespaces = snapshot.view.namespaces.some(row => row.ns === view.ns)
        ? snapshot.view.namespaces.map(row => row.ns === view.ns ? view : row)
        : [...snapshot.view.namespaces, view]
      publish({
        status: 'ready',
        view: Object.freeze({ ...snapshot.view, namespaces: Object.freeze(namespaces) }),
        error: null,
      })
    },
  }
}

function createConfigForm(mirror, settings, namespace) {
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
    if (!mirrored.view) return
    const writable = mirrored.view.writable
    const view = mirrored.view.namespaces.find(row => row.ns === namespace)
    const next = view !== undefined
      ? Object.freeze({
        status: 'ready',
        value: view.value,
        base: view.base,
        user: view.user,
        revision: view.revision,
        writable,
      })
      : Object.freeze({
        status: 'unavailable',
        value: undefined,
        base: undefined,
        user: undefined,
        revision: undefined,
        writable,
      })
    if (!deepEqual(store.getSnapshot(), next)) store.set(next)
  }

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

  async function recover(generation) {
    if (disposed || generation !== writeGeneration) return
    pendingRevision = undefined
    await mirror.load().catch(() => {})
  }

  function mutate(ops, expectedRevision) {
    const ownedOps = JSON.parse(JSON.stringify(Array.isArray(ops) ? ops : []))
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
        if (isWriteRefusal(error)) {
          await recover(generation)
          return false
        }
        throw error
      }
      if (!response || typeof response !== 'object' || typeof response.ns !== 'string') {
        await recover(generation)
        return false
      }
      if (disposed) return true
      if (generation === writeGeneration) {
        pendingRevision = undefined
        mirror.acceptView(response)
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
      if (store.getSnapshot().status === 'loading') void mirror.ensure().catch(() => {})
      return stop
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
  const mirror = createSettingsMirror(namespace)

  const describe = () => Object.freeze({
    getSnapshot: mirror.getSnapshot,
    subscribe: mirror.subscribe,
    ensure: () => mirror.ensure(),
    acceptView: mirror.acceptView,
  })

  function get(entryId) {
    if (typeof entryId !== 'string' || entryId === '') throw new TypeError('configForms.get requires a namespace id')
    return createConfigForm(mirror, namespace, entryId)
  }

  function whileServed(namespaces, register) {
    if (!Array.isArray(namespaces) || typeof register !== 'function') return () => {}
    let dispose
    let active = true
    const sync = () => {
      if (!active) return
      const served = new Set((mirror.getSnapshot().view?.namespaces ?? []).map(row => row.ns))
      const watched = namespaces.some(item => served.has(item))
      if (watched && dispose === undefined) dispose = register(served)
      else if (!watched && dispose !== undefined) {
        const off = dispose
        dispose = undefined
        try { off?.() } catch { /* registration cleanup isolation */ }
      }
    }
    const unsubscribe = mirror.subscribe(sync)
    void mirror.ensure().catch(() => {})
    sync()
    return () => {
      if (!active) return
      active = false
      unsubscribe()
      const off = dispose
      dispose = undefined
      try { off?.() } catch { /* registration cleanup isolation */ }
    }
  }

  let developerForm
  const developerFormOf = () => {
    developerForm ??= get('ui-settings')
    return developerForm
  }
  const developerTools = Object.freeze({
    enabled: Object.freeze({
      getSnapshot: () => developerFormOf().getSnapshot().value?.enabled === true,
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
