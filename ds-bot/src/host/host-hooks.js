// Lightweight, deterministic host lifecycle hook bus (#3140).
// Installed before `store.js` so foundational modules emit lifecycle events without
// upward `rt.*` calls, and feature domains subscribe in deterministic install order
// without monkey-patching or overwriting shared `rt.*` properties.

export function createHostHooks() {
  /** @type {Map<string, Set<Function>>} */
  const listeners = new Map()
  /** @type {Map<string, number>} */
  const versions = new Map()

  function bumpVersion(name) {
    versions.set(name, (versions.get(name) ?? 0) + 1)
  }

  function on(name, listener) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('Host hook name must be a non-empty string')
    }
    if (typeof listener !== 'function') {
      throw new TypeError(`Host hook "${name}" listener must be a function`)
    }
    let set = listeners.get(name)
    if (set === undefined) {
      set = new Set()
      listeners.set(name, set)
    }
    if (!set.has(listener)) {
      set.add(listener)
      bumpVersion(name)
    }
    return () => {
      if (set.delete(listener)) {
        bumpVersion(name)
        if (set.size === 0) listeners.delete(name)
      }
    }
  }

  function has(name) {
    const set = listeners.get(name)
    return set !== undefined && set.size > 0
  }

  function count(name) {
    return listeners.get(name)?.size ?? 0
  }

  function version(name) {
    return versions.get(name) ?? 0
  }

  function emit(name, ...args) {
    const set = listeners.get(name)
    if (set === undefined || set.size === 0) return []
    const results = []
    for (const listener of [...set]) {
      results.push(listener(...args))
    }
    return results
  }

  function emitSome(name, ...args) {
    const set = listeners.get(name)
    if (set === undefined || set.size === 0) return false
    for (const listener of [...set]) {
      if (listener(...args) === true) return true
    }
    return false
  }

  function emitAny(name, ...args) {
    const set = listeners.get(name)
    if (set === undefined || set.size === 0) return false
    let matched = false
    for (const listener of [...set]) {
      if (listener(...args) === true) matched = true
    }
    return matched
  }

  async function emitAsync(name, ...args) {
    const set = listeners.get(name)
    if (set === undefined || set.size === 0) return []
    const results = []
    for (const listener of [...set]) {
      results.push(await listener(...args))
    }
    return results
  }

  return { on, has, count, version, emit, emitSome, emitAny, emitAsync }
}

export function ensureHostHooks(rt) {
  if (rt.hooks === undefined) rt.hooks = createHostHooks()
  return rt.hooks
}

export function install(rt) {
  ensureHostHooks(rt)
}
