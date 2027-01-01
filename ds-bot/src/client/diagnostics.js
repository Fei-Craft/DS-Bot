// What went wrong in this browser, for Settings → Feedback and the report it builds.
// Calls whose failures the interface swallows (polls, previews) still land here.
export {
  markNoted,
  noteClientError,
  quietly,
  clearClientErrors,
  clientErrors,
  isAuthLikeFailure,
  shouldShowProviderReason,
  extractProviderReason,
  knownFailure,
} from './diagnostics-core.js'
export { WHAT_MAX, clientFacts, failureLabel, failureLabelWithStatus, issueUrl } from './diagnostics-report.js'
