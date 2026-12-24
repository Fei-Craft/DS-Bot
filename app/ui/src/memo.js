import * as React from 'react'

// Unit tests run with minimal React stubs that omit React.memo and invoke components
// directly as functions; fall back to the unwrapped function in that environment.
// Kept inside `app/ui/src/` so direct Node ESM imports in `app/test/` resolve `react`
// from `app/node_modules` even in standalone `Desktop app profile` CI runs where
// `ds-bot/node_modules` is not installed.
export function memo(component, compare, displayName) {
  if (displayName && component.name !== displayName) {
    Object.defineProperty(component, 'name', { value: displayName, configurable: true })
  }
  if (typeof React.memo === 'function') {
    const wrapped = React.memo(component, compare)
    if (displayName) wrapped.displayName = displayName
    return wrapped
  }
  return component
}
