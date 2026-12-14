// Dual-version compatibility helper for DSH tool execution lookup.
// DSH 0.2.2 exposes `ctx.tools.executable(name, agent, toolSet)` (and `get()`).
// DSH 0.2.3 snapshots each model step's tool definitions onto `exec.definition` and
// revalidates at dispatch start that the live registry still offers that exact object:
// top-level calls (`exec.parent === undefined`, even though `rootCallId` is set on every
// execution) resolve against the selected root via `ctx.tools.get(name, agent)`. Nested
// PTC calls (`exec.parent !== undefined`) resolve against `ctx.tools.registered(name, agent)`
// when runtime-visible (note: `registered` is currently a private `ToolsService` helper,
// not part of the public `ToolRegistry` surface; if absent, falling back to `get()` yields
// `undefined` and safely defers to `next()`).
// Callers bypassing `next()` must neither fall back to live lookups when `exec.definition`
// is absent nor run a stale `exec.definition` after replacement/unload.

export function isModernToolRegistry(tools) {
  return (typeof tools?.getAll === 'function' || typeof tools?.registered === 'function')
    && typeof tools?.schemas !== 'function'
    && typeof tools?.executable !== 'function'
}

export function resolveExecutionDefinition(tools, exec) {
  const hasCaptured = exec !== null && typeof exec === 'object' && Object.hasOwn(exec, 'definition')
  if (hasCaptured || isModernToolRegistry(tools)) {
    const captured = exec?.definition
    if (captured === undefined) return undefined
    const name = exec?.name
    if (typeof name === 'string' && name !== '') {
      const isNested = exec.parent !== undefined
      const lookup = isNested && typeof tools?.registered === 'function'
        ? () => tools.registered(name, exec.agent)
        : typeof tools?.get === 'function'
          ? () => tools.get(name, exec.agent)
          : undefined
      if (lookup !== undefined) {
        let live
        try {
          live = lookup()
        } catch {
          return undefined
        }
        if (live !== captured) return undefined
      }
    }
    return captured
  }
  const name = exec?.name
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') return tools.executable(name, exec.agent, exec.toolSet)
  return tools?.get?.(name, exec.agent, exec.toolSet)
}

// Enumerate the tools `scope` may call as program bindings, across DSH 0.2.2 and 0.2.3.
// Returns the admitted definitions (already filtered to executable entries), or
// `undefined` when the host offers no enumeration at all — callers fail closed on that
// instead of throwing on the removed 0.2.2-only APIs (#3633).
// - An explicit `toolSet` (step admission) is authoritative on every host version:
//   its `view(scope)` is the enumeration source, so a step that excluded a tool can
//   never re-admit it through a wider registered set. A missing/throwing view fails
//   closed (`undefined`), never falls through to the unfiltered service enumeration.
// - DSH 0.2.2: `definitions(scope)` filtered by `executable(name, scope) === tool`, so
//   shadowed/masked entries never become bindings.
// - DSH 0.2.3: `definitions`/`executable` are gone; `getAll(scope)` already applies
//   shadowing and restrictions for the scope's selected root, so its entries are the
//   admitted set. A PTC root there serves only `run_code` — callers drop it — hence an
//   empty result rather than approximate bindings from registrations ds-bot cannot see.
export function admittedToolEntries(tools, scope, toolSet) {
  if (toolSet !== undefined && toolSet !== null) {
    if (typeof toolSet.view !== 'function') return undefined
    let view
    try {
      view = toolSet.view(scope)
    } catch {
      return undefined
    }
    if (view === undefined || view === null || typeof view.values !== 'function') return undefined
    let entries
    try {
      entries = [...view.values()]
    } catch {
      return undefined
    }
    return entries.filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
  }
  if (typeof tools?.definitions === 'function') {
    let defs
    try {
      defs = tools.definitions(scope)
    } catch {
      return undefined
    }
    if (!Array.isArray(defs)) return undefined
    if (typeof tools?.executable !== 'function') return defs.filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string')
    try {
      return defs.filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string' && tools.executable(tool.name, scope) === tool)
    } catch {
      return undefined
    }
  }
  if (typeof tools?.getAll === 'function') {
    try {
      const entries = tools.getAll(scope)
      return Array.isArray(entries) ? entries.filter(tool => tool !== null && typeof tool === 'object' && typeof tool.name === 'string') : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

// Check whether a named tool is currently executable for `exec.agent` across DSH 0.2.2 and 0.2.3.
// On 0.2.2, `tools.executable(name, agent, toolSet)` honors agent masking and per-step `toolSet`.
// On 0.2.3 (`executable` removed):
// - Direct calls (`exec.parent === undefined`) check the selected root via `tools.get(name, agent)`
//   AND honor `exec.toolStep.declares(live)` when a `ToolStep` snapshot is attached, so tools added
//   or replaced after step capture are not admitted in the same step.
// - Nested PTC calls (`exec.parent !== undefined`) have no public `ToolStep` API for pinned program
//   bindings yet; they fall back to the runtime-visible private `tools.registered(name, agent)` when
//   present and fail closed (`undefined`) otherwise.
// Registry or snapshot lookup errors fail closed (`undefined`).
export function lookupExecutableTool(tools, name, exec) {
  if (typeof name !== 'string' || name === '') return undefined
  if (typeof tools?.executable === 'function') {
    try {
      return tools.executable(name, exec?.agent, exec?.toolSet)
    } catch {
      return undefined
    }
  }
  if (exec?.parent !== undefined) {
    if (typeof tools?.registered !== 'function') return undefined
    let live
    try {
      live = tools.registered(name, exec?.agent)
    } catch {
      return undefined
    }
    if (live === undefined) return undefined
    // Nested callers attach their admission snapshot in `toolSet` (0.2.2 shape)
    // or in the pass-through `toolStep` slot (0.2.3 pipeline). When either is an
    // explicit view-bearing object, it is authoritative: a tool absent from the
    // admission view must never execute, even though `registered()` itself is
    // admission-blind. A real 0.2.3 `ToolStep` carries no `view` — the host
    // pipeline already pins it — and no attachment keeps the legacy behavior.
    const admission = [exec?.toolSet, exec?.toolStep].find(candidate => typeof candidate?.view === 'function')
    if (admission !== undefined) {
      let view
      try {
        view = admission.view(exec?.agent)
      } catch {
        return undefined
      }
      if (view === undefined || view === null || typeof view.has !== 'function' || !view.has(name)) return undefined
    }
    return live
  }
  if (typeof tools?.get !== 'function') return undefined
  let live
  try {
    live = tools.get(name, exec?.agent)
  } catch {
    return undefined
  }
  if (live === undefined) return undefined
  const step = exec?.toolStep
  if (step !== undefined) {
    if (typeof step?.declares !== 'function') return undefined
    try {
      if (!step.declares(live)) return undefined
    } catch {
      return undefined
    }
  }
  return live
}

// Whether the tools service of `scope` currently resolves to a usable execution
// surface. Both host versions keep an unloaded selection fail-closed (no fallback
// to the deployment default), so a throwing lookup is exactly the condition the
// native fallback must repair; any successful resolution means the scope is live.
export function isToolSurfaceAvailable(tools, scope) {
  if (typeof tools?.selectExecutor === 'function') {
    try {
      tools.selectExecutor(scope)
      return true
    } catch {
      return false
    }
  }
  if (typeof tools?.getAll === 'function') {
    try {
      tools.getAll(scope)
      return true
    } catch {
      return false
    }
  }
  return false
}
