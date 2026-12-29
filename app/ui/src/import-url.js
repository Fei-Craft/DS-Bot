// Pure cache-busting helper for retrying failed dynamic module imports.
// Re-exported from the single shared implementation in ds-bot/src/client/chunk-retry.js
// (via the allowed reload-action boundary) so retryable-lazy, plugin-runtime, and
// dsh-client-bridge stay acyclic and in sync.
export { bustImportUrl } from '../../../ds-bot/src/client/reload-action.js'
