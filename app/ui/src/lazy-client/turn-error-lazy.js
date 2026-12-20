// Desktop-only lazy wrapper for ds-bot/src/client/turn-error.js: keeps lightweight pure
// helpers (`retryShown`, `failureFacts`, `failureText`) synchronous via `turn-error-model.js`
// while deferring `FailureCell` UI into an on-demand chunk isolated inside a compact error boundary.
import { createCompactLazy } from './compact-lazy.js'

export {
  blockedForFailure,
  CREDENTIAL_CODES,
  failureFacts,
  failureText,
  INPUT_CONTENT_BLOCKED,
  KEY_CODES,
  retryShown,
  retryShownForFailure,
  SIGNED_OUT,
} from '../../../../ds-bot/src/client/turn-error-model.js'

export const FailureCell = createCompactLazy({
  name: 'turn-error',
  load: () => import('../../../../ds-bot/src/client/turn-error.js'),
  chunkPattern: 'turn-error',
  pick: m => m.FailureCell,
})
