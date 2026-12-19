// Per-domain version counters for host live state subviews.
// Each domain starts at version 1 and increments only when its underlying runtime
// state changes, allowing `state` polls to skip unchanged subview rebuilds and
// send field-level deltas prefixed with a per-run UUID (`liveRun`).
import { randomUUID } from 'node:crypto'

export const LIVE_DOMAINS = Object.freeze([
  'secretStore',
  'secrets',
  'activity',
  'work',
  'memoryNews',
  'memoryReviews',
  'learning',
  'learningSettled',
  'connectors',
  'capabilityStatuses',
  'phone',
  'cloudAuth',
  'api',
  'imStatus',
  'imVia',
  'apiVia',
  'readOnly',
  'computerLive',
  'browserHolds',
  'inbox',
  'plugins',
  'speech',
  'userQuestions',
  'sessionQueues',
  'botTails',
  'telemetryPrompt',
  'releaseNotes',
  'sideAppOpens',
  'corruptSessions',
])

export const LIVE_DOMAIN_SET = new Set(LIVE_DOMAINS)

// Computer-local live domains excluded from remote/relay/phone state payloads.
export const REMOTE_EXCLUDED_LIVE_DOMAINS = new Set([
  'api',
  'telemetryPrompt',
  'releaseNotes',
  'userQuestions',
  'sessionQueues',
  'sideAppOpens',
  'corruptSessions',
])

export function install(rt) {
  const run = randomUUID()
  /** @type {Record<string, number>} */
  const versions = Object.create(null)
  for (const domain of LIVE_DOMAINS) versions[domain] = 1
  let globalSeq = 1
  let remoteSeq = 1

  const bumpLive = (...domains) => {
    let changed = false
    let remoteChanged = false
    if (domains.length === 0) {
      for (const domain of LIVE_DOMAINS) versions[domain] += 1
      changed = true
      remoteChanged = true
    } else {
      for (const domain of domains) {
        if (LIVE_DOMAIN_SET.has(domain)) {
          versions[domain] += 1
          changed = true
          if (!REMOTE_EXCLUDED_LIVE_DOMAINS.has(domain)) remoteChanged = true
        }
      }
    }
    if (changed) globalSeq += 1
    if (remoteChanged) remoteSeq += 1
    return globalSeq
  }

  const versionOf = domain => versions[domain] ?? 0
  const tokenOf = domain => `${run}:${versions[domain] ?? 0}`
  const seq = ({ remote = false } = {}) => (remote ? remoteSeq : globalSeq)
  const key = ({ remote = false } = {}) => `${run}:${remote ? remoteSeq : globalSeq}`

  rt.bumpLive = bumpLive
  rt.liveVersions = { run, versionOf, tokenOf, seq, key }
}
