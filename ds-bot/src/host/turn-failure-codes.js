// Failures that require model or local-agent repair, not a transient retry.
export const BLOCKING_CODES = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'QUOTA', 'ACCOUNT_QUOTA', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_SIGNED_OUT', 'ACCOUNT_TOKEN_INVALID', 'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_SIGNIN', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR'])

// Automatic pauses must not wake queued messages behind them.
export const PAUSED_CODES = new Set(['TURN_PAUSED_LOOP', 'TURN_PAUSED_SWITCH_LIMIT'])

// Recovery failures of a specific conversation, not of its model or agent.
export const HOST_BLOCKING_CODES = new Set(['PART_SWITCH_FAILED'])

// Fault scopes whose backend/endpoint is resolved per workspace folder (ACP and
// custom-provider CLI routes). A fault in one folder must not lock out healthy
// conversations in other folders that can neither share nor clear it.
export const isWorkspaceFaultScope = scope => typeof scope === 'string'
  && (scope.startsWith('local-acp:') || scope.startsWith('local-custom:'))
