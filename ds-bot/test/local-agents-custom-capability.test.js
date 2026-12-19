import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { fakeContext } from './fake-ctx.js'

// localAgentCapability() is what the coordination scheduler asks for a Bot's
// execution boundaries before it dispatches a work item (dsh-adapter.js) and what
// handoffs read. splitProfileRoute() only understands `<cli>@<profile>` routes, so
// a custom ACP route ('local-acp-<id>') has to fall back to the route itself:
// reading `.baseRoute` off that null threw
// "Cannot read properties of null (reading 'baseRoute')" and every delegation to
// such a Bot failed before a turn could start (issues #2647, #2653).
function installRt({ custom = [] } = {}) {
  const ctx = fakeContext()
  const rt = {
    ctx,
    state: { bots: {}, localAgents: { custom, sessions: {} } },
    teamTools: [],
    warn() {},
    save: async () => {},
  }
  installLocalAgents(rt)
  return { rt, ctx }
}

test('a custom ACP route reports its engine kind instead of crashing', (t) => {
  const { rt, ctx } = installRt({ custom: [{ id: 'pi', name: 'Pi', command: process.execPath, args: [] }] })
  t.after(() => ctx.dispose())

  const capability = rt.localAgentCapability({ model: 'local-acp-pi/default' })
  assert.equal(capability.isLocalAgent, true)
  assert.equal(capability.engineKind, 'acp')
  // ACP engines process one prompt at a time, so a custom agent never steers mid-turn.
  assert.equal(capability.supportsSteer, false)
})

test('built-in and profile routes keep their own engine', (t) => {
  const { rt, ctx } = installRt()
  t.after(() => ctx.dispose())

  assert.equal(rt.localAgentCapability({ model: 'local-codex-cli/default' }).engineKind, 'codex')
  assert.equal(rt.localAgentCapability({ model: 'local-claude-code@work/default' }).engineKind, 'claude')
})

test('a route whose custom agent was removed degrades without throwing', (t) => {
  const { rt, ctx } = installRt({ custom: [] })
  t.after(() => ctx.dispose())

  // The Bot still names the route its agent had; the engine is simply unknown.
  const orphan = rt.localAgentCapability({ model: 'local-acp-gone/default' })
  assert.equal(orphan.isLocalAgent, true)
  assert.equal(orphan.engineKind, null)
  assert.equal(orphan.supportsSteer, false)
})

test('unknown and missing routes do not throw', (t) => {
  const { rt, ctx } = installRt()
  t.after(() => ctx.dispose())

  assert.equal(rt.localAgentCapability({ model: 'local-nope-cli/default' }).engineKind, null)
  assert.equal(rt.localAgentCapability({ model: '' }).isLocalAgent, false)
  assert.equal(rt.localAgentCapability({ model: 'opencode-go/deepseek-v4.1-flash' }).isLocalAgent, false)
})
