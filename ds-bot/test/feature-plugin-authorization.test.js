import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decidePluginAuthorization as decide, nextPluginGeneration } from '../src/host/feature-plugin-authorization.js'

const bot = { kind: 'bot', id: 'reviewer' }
const app = { kind: 'app', id: bot.id }
const scope = {
  subject: bot, component: 'source/package/mcp/search', revision: 'r1', generation: 4,
  operation: 'read', target: 'archive', purpose: 'lookup',
}
function facts(session = {}, subject = bot) {
  const request = { ...scope, subject }
  return structuredClone({
    request, current: { ...request, enabled: true, terminated: false }, grant: { ...request },
    session: {
      intent: 'execute', channel: 'local', readOnly: false, privacy: 'allowed',
      group: 'inherit', memberAllowed: true, hardAllowed: true, recipient: null, ...session,
    },
  })
}

const proceed = { decision: 'continue', reasonCode: 'within-grant' }
const deny = reasonCode => ({ decision: 'deny', reasonCode })
const manual = reasonCode => ({ decision: 'manual', reasonCode })
const select = { intent: 'select', channel: 'bot', privateBot: false }
const main = { id: 'leader', main: true }

for (const [name, session, expected] of [
  ['ordinary Bot selects its own grant', { ...select, actor: { id: bot.id, main: false } }, proceed],
  ['ordinary Bot cannot configure peers', { ...select, actor: { ...main, main: false } }, deny('forbidden-selection')],
  ['Main Bot selects for public member', { ...select, actor: main }, proceed],
  ['Main Bot cannot configure private member', { ...select, actor: main, privateBot: true }, deny('forbidden-selection')],
  ['group task overrides member allow', { group: 'deny' }, deny('session-denied')],
  ['group overrides member deny', { group: 'allow', memberAllowed: false }, proceed],
  ['ungrouped task follows member', { memberAllowed: false }, deny('session-denied')],
  ['group cannot lift hard restrictions', { group: 'allow', hardAllowed: false }, deny('session-denied')],
  ['delegate uses receiver grant', { recipient: bot.id }, proceed],
  ['delegate cannot borrow sender grant', { recipient: 'other' }, deny('wrong-recipient')],
  ['private data stays isolated', { privacy: 'blocked' }, deny('private')],
  ['sharing requires a human even after read consent', { privacy: 'share' }, manual('privacy-share')],
  ['local plugin consent is manual', { intent: 'grant' }, manual('plugin-confirmation')],
  ['read-only cannot confirm sharing', { privacy: 'share', readOnly: true }, deny('read-only')],
  ['read-only cannot grant', { intent: 'grant', readOnly: true }, deny('read-only')],
  ['read-only cannot select', { intent: 'select', readOnly: true }, deny('read-only')],
]) test(name, () => assert.deepEqual(decide(facts(session)), expected))

for (const channel of ['remote', 'api', 'im', 'bot']) {
  test(channel + ' cannot confirm consent or private sharing', () => {
    for (const policy of [{ intent: 'grant' }, { privacy: 'share' }]) {
      const input = facts({ channel, ...policy })
      for (const field of ['current', 'grant']) {
        Object.defineProperty(input, field, { get() { throw new Error('probed ' + field) } })
      }
      assert.deepEqual(decide(input), deny('local-only'))
    }
  })
}

function pluginStateVariants(input) {
  return [
    ['missing', { current: null }],
    ['disabled', { current: { ...input.current, enabled: false } }],
    ['terminated', { current: { ...input.current, terminated: true } }],
    ['stale generation', { current: { ...input.current, generation: 5 } }],
    ['stale revision', { current: { ...input.current, revision: 'r2' } }],
    ['stale scope', { current: { ...input.current, component: 'other' } }],
    ['ungranted', { grant: null }],
    ['invalid grant', { grant: {} }],
    ['member denied', { session: { ...input.session, memberAllowed: false } }],
  ]
}

for (const channel of ['remote', 'api', 'im', 'bot']) {
  test(channel + ' cannot infer plugin state from local-only requests', () => {
    for (const session of [{ intent: 'grant' }, { privacy: 'share' }]) {
      const input = facts({ ...session, channel })
      for (const [state, variants] of pluginStateVariants(input)) {
        assert.deepEqual(decide({ ...input, ...variants }), deny('local-only'), state)
      }
    }
  })
}

test('a privacy-blocked request cannot infer plugin state from the refusal', () => {
  for (const intent of ['execute', 'grant']) {
    const input = facts({ intent, privacy: 'blocked' })
    for (const [state, variants] of pluginStateVariants(input)) {
      assert.deepEqual(decide({ ...input, ...variants }), deny('private'), state)
    }
  }
})

test('a Main Bot cannot infer a private member’s grant from the refusal', () => {
  const input = facts({ ...select, actor: main, privateBot: true })
  assert.deepEqual(decide({ ...input, grant: null }), deny('forbidden-selection'))
})

for (const actor of [main, { ...main, main: false }]) {
  test(`a ${actor.main ? 'Main' : 'peer'} Bot cannot infer a private member’s plugin state from the refusal`, () => {
    const input = facts({ ...select, actor, privateBot: true })
    for (const current of [null, { ...input.current, enabled: false }, { ...input.current, terminated: true },
      { ...input.current, generation: 5 }, { ...input.current, revision: 'r2' },
      { ...input.current, component: 'other' }]) {
      assert.deepEqual(decide({ ...input, current }), deny('forbidden-selection'), JSON.stringify(current))
    }
    for (const policy of [{ memberAllowed: false }, { privacy: 'blocked' }]) {
      assert.deepEqual(decide({ ...input, session: { ...input.session, ...policy } }),
        deny('forbidden-selection'), JSON.stringify(policy))
    }
  })
}

test('a pending local confirmation expires when consent changes', () => {
  const input = facts({ intent: 'grant' })
  input.grant = null
  assert.deepEqual(decide(input), manual('plugin-confirmation'))
  input.current.generation++
  assert.deepEqual(decide(input), deny('stale-generation'))
})

test('installation, activation and visibility never supply consent', () => {
  for (const mode of ['resident', 'catalog', 'off']) {
    const input = { ...facts(), installed: true, firstActivation: true, mode, grant: null }
    assert.deepEqual(decide(input), deny('ungranted'))
    assert.deepEqual(decide({ ...input, session: facts({ ...select, actor: main }).session }), deny('ungranted'))
    assert.deepEqual(decide({ ...input, session: facts({ intent: 'grant' }).session }), manual('plugin-confirmation'))
  }
})

test('an App or a copy needs its own grant even with the same component', () => {
  for (const subject of [app, { ...bot, id: 'copy' }]) {
    const input = facts({}, subject)
    assert.deepEqual(decide(input), proceed)
    assert.deepEqual(decide({ ...input, grant: scope }), deny('outside-grant'))
  }
})

test('recheck every scope dimension after waiting, even if the new scope has consent', () => {
  for (const [key, value] of Object.entries({ subject: app, component: 'other', operation: 'send',
    target: 'team', purpose: 'export', revision: 'r2', generation: 5 })) {
    const input = facts()
    input.grant[key] = value
    assert.deepEqual(decide(input), deny('outside-grant'), key)
    input.current[key] = value
    const reason = { generation: 'stale-generation', revision: 'stale-revision' }[key] ?? 'stale-request'
    assert.deepEqual(decide(input), deny(reason), key)
  }
})

test('revocation survives reapproval of identical content and overrides a late approval', () => {
  const input = facts()
  assert.deepEqual(decide(input), proceed)
  input.current.generation = nextPluginGeneration(input.current.generation)
  input.grant = null
  input.approved = true
  assert.deepEqual(decide(input), deny('stale-generation'))
  input.grant = { ...scope, generation: 5 }
  assert.deepEqual(decide(input), deny('stale-generation'))
  input.current.enabled = false
  assert.deepEqual(decide(input), deny('disabled'))
  input.current.terminated = true
  assert.deepEqual(decide(input), deny('terminated'))
  for (const invalid of [-1, 1.5, undefined, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => nextPluginGeneration(invalid), RangeError)
  }
})

test('missing required facts and unknown policy values fail closed', () => {
  for (const part of ['request', 'current', 'session', 'grant']) {
    for (const key of Object.keys(facts()[part])) {
      const input = facts()
      delete input[part][key]
      assert.equal(decide(input).decision, 'deny', part + '.' + key)
    }
  }
  for (const key of ['group', 'privacy', 'intent', 'channel', 'hardAllowed', 'readOnly']) {
    assert.deepEqual(decide(facts({ [key]: 'unknown' })), deny('incomplete'), key)
  }
})
