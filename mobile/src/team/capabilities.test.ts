import assert from 'node:assert/strict'
import test from 'node:test'
import { capabilityStatusFor, capabilityStatusText, unapprovedCapabilitiesFor } from './capabilities.ts'
import { setLang } from '../ui/i18n.ts'

test('capabilityStatusFor resolves nested per-bot capabilityStatuses with severity order', () => {
  const statuses = {
    botA: {
      github: { state: 'ready' },
      postgres: { state: 'connecting' },
    },
    botB: {
      github: { state: 'needs-approval' },
      postgres: { state: 'error', error: 'ECONNREFUSED' },
    },
  }
  assert.deepEqual(capabilityStatusFor(statuses, 'github', { bots: [{ id: 'botA' }, { id: 'botB' }] }), { state: 'needs-approval' })
  assert.deepEqual(capabilityStatusFor(statuses, 'postgres', { bots: [{ id: 'botA' }, { id: 'botB' }] }), { state: 'error', error: 'ECONNREFUSED' })
  assert.equal(capabilityStatusFor(statuses, 'missing'), undefined)
})

test('capabilityStatusFor supports legacy flat map and unapproved fallback', () => {
  assert.deepEqual(capabilityStatusFor({ fetch: { state: 'ready' } }, 'fetch'), { state: 'ready' })
  assert.deepEqual(capabilityStatusFor(undefined, 'fetch', { item: { approved: false } }), { state: 'needs-approval' })
  assert.deepEqual(capabilityStatusFor({}, 'fetch', { item: { status: 'needs-approval' } }), { state: 'needs-approval' })
})

test('unapprovedCapabilitiesFor resolves stdio MCP targets for direct items and packs', () => {
  const items = [
    { name: 'local-a', kind: 'mcp', transport: 'stdio', approved: false },
    { name: 'local-b', kind: 'mcp', transport: 'stdio', approved: true },
    { name: 'remote-c', kind: 'mcp', transport: 'streamable-http', approved: false },
    { name: 'guide', kind: 'skill' },
    { name: 'pack-mixed', kind: 'pack', items: ['guide', 'remote-c', 'local-a', 'local-b', 'local-a'] },
  ]
  const statuses = {
    bot1: {
      'local-b': { state: 'needs-approval' },
      'pack-mixed': { state: 'needs-approval' },
    },
  }
  assert.deepEqual(unapprovedCapabilitiesFor(items, statuses, items[0]), ['local-a'])
  assert.deepEqual(unapprovedCapabilitiesFor(items, statuses, items[2]), [])
  assert.deepEqual(unapprovedCapabilitiesFor(items, statuses, items[3]), [])
  assert.deepEqual(unapprovedCapabilitiesFor(items, statuses, items[4], [{ id: 'bot1' }]), ['local-a', 'local-b'])
})

// A status the phone cannot resolve must read as unknown, not erase the status from
// the row (#1523): the Issue asks for 「空值或缺失时显示未知」.
test('a missing or empty status reads as unknown in both languages', (t) => {
  t.after(() => setLang('system'))
  setLang('zh')
  assert.equal(capabilityStatusText(undefined), '未知')
  assert.equal(capabilityStatusText({}), '未知')
  setLang('en')
  assert.equal(capabilityStatusText(undefined), 'Unknown')
  assert.equal(capabilityStatusText({}), 'Unknown')
})

// The statuses the host does send keep their copy; a state this build does not know
// keeps the old "connecting" text, not unknown.
test('known statuses keep their text and an unknown state stays connecting', (t) => {
  t.after(() => setLang('system'))
  setLang('zh')
  assert.equal(capabilityStatusText({ state: 'ready' }), '就绪')
  assert.equal(capabilityStatusText({ state: 'needs-approval' }), '需要批准')
  assert.equal(capabilityStatusText({ state: 'error', error: 'ECONNREFUSED' }), '连接失败：ECONNREFUSED')
  assert.equal(capabilityStatusText({ state: 'something-new' }), '正在连接…')
  setLang('en')
  assert.equal(capabilityStatusText({ state: 'ready' }), 'Ready')
  assert.equal(capabilityStatusText({ state: 'needs-approval' }), 'Needs approval')
  assert.equal(capabilityStatusText({ state: 'error', error: 'ECONNREFUSED' }), 'Could not connect: ECONNREFUSED')
  assert.equal(capabilityStatusText({ state: 'something-new' }), 'Connecting…')
})

// A capability the Bot can never reach is reported as such, not as a connection that never
// finishes: the host sends `unsupported` for MCP and skills on a local CLI Bot (#3895).
test('an unreachable capability says so instead of connecting forever', (t) => {
  t.after(() => setLang('system'))
  setLang('zh')
  assert.equal(capabilityStatusText({ state: 'unsupported' }), '本地 CLI 上不可用')
  setLang('en')
  assert.equal(capabilityStatusText({ state: 'unsupported' }), 'Not available on a local CLI')
  // It is real information, but a failure or a pending approval still says more.
  const statuses = { botA: { echo: { state: 'unsupported' } }, botB: { echo: { state: 'error', error: 'ECONNREFUSED' } } }
  assert.deepEqual(capabilityStatusFor(statuses, 'echo', { bots: [{ id: 'botA' }, { id: 'botB' }] }), { state: 'error', error: 'ECONNREFUSED' })
  assert.deepEqual(capabilityStatusFor({ botA: { echo: { state: 'unsupported' } } }, 'echo', { bots: [{ id: 'botA' }] }), { state: 'unsupported' })
})

// The host reports catalog-only entries, pack children and empty packs on a local CLI as
// `unsupported`; the phone must show that instead of falling back to an approval button.
test('an unsupported local-CLI capability hides the approval prompt and button', (t) => {
  t.after(() => setLang('system'))
  const items = [
    { name: 'echo', kind: 'mcp', transport: 'stdio', approved: false },
    { name: 'bundle', kind: 'pack', items: ['echo'] },
  ]
  const statuses = { local: { echo: { state: 'unsupported' }, bundle: { state: 'unsupported' } } }
  const bots = [{ id: 'local' }]
  setLang('en')
  assert.deepEqual(capabilityStatusFor(statuses, 'echo', { bots, item: items[0] }), { state: 'unsupported' })
  assert.equal(capabilityStatusText(capabilityStatusFor(statuses, 'echo', { bots, item: items[0] })), 'Not available on a local CLI')
  assert.deepEqual(unapprovedCapabilitiesFor(items, statuses, items[0], bots), [])
  // A pack row must not offer approval for a child that is unreachable.
  assert.deepEqual(unapprovedCapabilitiesFor(items, statuses, items[1], bots), [])
  // A model-route Bot with the same unapproved stdio MCP still gets needs-approval and the button.
  const modelStatuses = { model: {} }
  assert.deepEqual(capabilityStatusFor(modelStatuses, 'echo', { bots: [{ id: 'model' }], item: items[0] }), { state: 'needs-approval' })
  assert.deepEqual(unapprovedCapabilitiesFor(items, modelStatuses, items[0], [{ id: 'model' }]), ['echo'])
  assert.deepEqual(unapprovedCapabilitiesFor(items, modelStatuses, items[1], [{ id: 'model' }]), ['echo'])
})
