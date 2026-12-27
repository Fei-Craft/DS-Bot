const fields = ['component', 'revision', 'operation', 'target', 'purpose']
const text = value => typeof value === 'string' && value.trim().length > 0
const generationValid = value => Number.isSafeInteger(value) && value >= 0
const deny = reasonCode => ({ decision: 'deny', reasonCode })

// Persist the increment before cleanup on revoke, narrowing, disable, termination or regrant.
// The host must never reuse a generation, even after removal and reinstall.
export function nextPluginGeneration(generation) {
  if (!generationValid(generation) || generation === Number.MAX_SAFE_INTEGER) {
    throw Object.assign(new RangeError('Invalid or exhausted plugin generation'), { code: 'bot/refused' })
  }
  return generation + 1
}

function validScope(scope) {
  return ['bot', 'app'].includes(scope?.subject?.kind) && text(scope.subject.id) &&
    generationValid(scope.generation) && fields.every(key => text(scope[key]))
}

function sameScope(a, b) {
  return a.subject.kind === b.subject.kind && a.subject.id === b.subject.id &&
    a.generation === b.generation && fields.every(key => a[key] === b[key])
}

function validSession(s) {
  return ['execute', 'select', 'grant'].includes(s?.intent) &&
    ['local', 'remote', 'im', 'api', 'bot'].includes(s.channel) &&
    ['allowed', 'blocked', 'share'].includes(s.privacy) &&
    ['inherit', 'allow', 'deny'].includes(s.group) &&
    typeof s.memberAllowed === 'boolean' && typeof s.hardAllowed === 'boolean' &&
    typeof s.readOnly === 'boolean' && (s.recipient === null || text(s.recipient)) &&
    (s.intent !== 'select' || s.channel !== 'bot' ||
      (text(s.actor?.id) && typeof s.actor.main === 'boolean' && typeof s.privateBot === 'boolean'))
}

// A scope binds one Bot or App to one opaque component, reviewed revision, operation,
// target, purpose and generation. Continue still requires the original action approval.
// Keep the original request frozen. Re-resolve current scope, one user-approved grant
// (null if absent) and session facts after waits and immediately before each effect.
// hardAllowed includes execution restrictions in read-only sessions. Only the host
// can resolve a privacy prompt into fresh facts. A confirmation flag has no authority.
export function decidePluginAuthorization(facts) {
  const { request, session } = facts ?? {}
  if (!validScope(request) || !validSession(session)) return deny('incomplete')

  const { intent, channel, group, recipient, privacy, actor } = session
  if (channel !== 'local' && (intent === 'grant' || privacy === 'share')) return deny('local-only')
  const { subject } = request
  if (intent === 'select' && channel !== 'local') {
    if (channel !== 'bot' || subject.kind !== 'bot' ||
        (actor.id !== subject.id && (!actor.main || session.privateBot))) return deny('forbidden-selection')
  }
  if (intent === 'grant' && channel !== 'local') return deny('local-only')
  if (privacy === 'blocked' || (privacy === 'share' && intent !== 'execute')) return deny('private')
  if (privacy === 'share' && channel !== 'local') return deny('local-only')

  const { current, grant } = facts
  if (current?.terminated === true) return deny('terminated')
  if (current?.enabled === false) return deny('disabled')
  if (current?.terminated !== false || current.enabled !== true ||
      !validScope(current) || (grant !== null && !validScope(grant))) {
    return deny('incomplete')
  }
  if (request.generation !== current.generation) return deny('stale-generation')
  if (request.revision !== current.revision) return deny('stale-revision')
  if (!sameScope(request, current)) return deny('stale-request')

  if (!session.hardAllowed || group === 'deny' || (group === 'inherit' && !session.memberAllowed)) {
    return deny('session-denied')
  }
  if (recipient !== null && (subject.kind !== 'bot' || recipient !== subject.id)) return deny('wrong-recipient')
  if (session.readOnly && (intent !== 'execute' || privacy === 'share')) return deny('read-only')
  if (intent !== 'grant') {
    if (!grant) return deny('ungranted')
    if (!sameScope(request, grant)) return deny('outside-grant')
  }
  if (intent === 'grant' || privacy === 'share') {
    return { decision: 'manual', reasonCode: intent === 'grant' ? 'plugin-confirmation' : 'privacy-share' }
  }
  return { decision: 'continue', reasonCode: 'within-grant' }
}
