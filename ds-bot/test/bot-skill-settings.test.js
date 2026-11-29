import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  export { BotSkillSettings } from './src/client/bot-skill-settings.js'
  export { teamActions } from './src/client/team-actions.js'
`)
const tick = () => new Promise(resolve => setImmediate(resolve))
const walk = node => Array.isArray(node) ? node.flatMap(walk)
  : !node || typeof node !== 'object' ? [] : [node, ...walk(node.children)]
const text = node => Array.isArray(node) ? node.map(text).join('')
  : typeof node === 'string' ? node : text(node?.children ?? [])
const Card = ({ children }) => children

function editor(t, fields, catalog) {
  const { React, render, unmount } = makeStatefulReact()
  t.after(unmount)
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', 'cancelAnimationFrame', code)(mod, mod.exports, () => React, () => {})
  const { BotSkillSettings, teamActions } = mod.exports
  const bot = { id: 'writer', ...fields }
  const reads = [], writes = [], errors = []
  const actions = teamActions({
    call: (op, payload) => {
      if (op === 'bot-skill-catalog') {
        reads.push(payload)
        return catalog()
      }
      assert.equal(op, 'update-bot')
      writes.push(payload)
      const gate = Promise.withResolvers()
      response = gate
      return gate.promise.then(() => { bot.dshSkills = payload.dshSkills })
    },
    after: promise => promise,
  })
  let response
  const run = promise => promise.then(() => true, e => { errors.push(e.message); return false })
  const draw = () => render(React.createElement(BotSkillSettings, { key: bot.id, bot, actions, run, Card }))
  const button = label => walk(draw()).find(n => n.type === 'button' && text(n) === label)
  const input = name => walk(draw()).find(n => n.type === 'input' && n.props['aria-label'] === name)
  return {
    reads, writes, errors, bot, button, input, text: () => text(draw()),
    check: (name, checked) => input(name).props.onChange({ target: { checked } }),
    settle: async error => {
      if (error) response.reject(new Error(error))
      else response.resolve()
      await tick()
    },
  }
}

test('legacy defaults, an explicit empty list and restoring defaults are distinct through the host actions', async t => {
  const page = editor(t, {}, async () => [])
  assert.equal(page.button('Use DSH defaults').props['aria-pressed'], true)
  assert.deepEqual(page.reads, [])
  page.button('Only selected skills').props.onClick()
  assert.match(page.text(), /Loading…/)
  await tick()
  assert.match(page.text(), /No DSH skills available/)
  assert.deepEqual(page.reads, [{ botId: 'writer' }])
  assert.deepEqual(page.writes, [])
  page.button('Save changes').props.onClick()
  assert.equal(page.button('Saving…').props.disabled, true)
  await page.settle()
  assert.equal(page.button('Only selected skills').props['aria-pressed'], true)
  page.button('Use DSH defaults').props.onClick()
  page.button('Save changes').props.onClick()
  await page.settle()
  assert.deepEqual(page.writes, [{ id: 'writer', dshSkills: [] }, { id: 'writer', dshSkills: null }])
})

test('rapid checkbox edits across filtered results preserve other selections and save once', async t => {
  const catalog = Array.from({ length: 80 }, (_, n) => ({ name: `skill-${n}`, description: n === 79 ? 'Monthly reporting' : '' }))
  const page = editor(t, { dshSkills: ['old', 'skill-0'] }, async () => catalog)
  page.text()
  await tick()
  assert.equal(page.input('old').props.checked, true)
  assert.match(page.text(), /oldUnavailable/)
  page.input('Search skills').props.onChange({ target: { value: 'RePorTiNg' } })
  assert.equal(page.input('skill-0'), undefined)
  page.check('skill-79', true)
  page.input('Search skills').props.onChange({ target: { value: '' } })
  page.check('old', false)
  page.check('skill-1', true)
  assert.deepEqual(page.writes, [])
  page.button('Save changes').props.onClick()
  await page.settle('Read-only team')
  assert.deepEqual(page.errors, ['Read-only team'])
  assert.equal(page.input('skill-79').props.checked, true)
  page.button('Save changes').props.onClick()
  await page.settle()
  assert.deepEqual(page.writes.map(p => p.dshSkills), [['skill-0', 'skill-79', 'skill-1'], ['skill-0', 'skill-79', 'skill-1']])
  assert.equal(page.button('Save changes'), undefined)
})

test('a failed catalog read preserves stored names and retries against the current working folder', async t => {
  const old = Promise.withResolvers()
  const requests = [() => old.promise, () => Promise.reject(new Error('Catalog offline')), () => Promise.resolve([{ name: 'new' }])]
  const page = editor(t, { workDir: '/first', dshSkills: ['stored'] }, () => requests.shift()())
  page.text()
  page.bot.workDir = '/second'
  page.text()
  old.resolve([{ name: 'stale' }])
  await tick()
  assert.match(page.text(), /Catalog offline/)
  assert.equal(page.input('stored').props.checked, true)
  assert.equal(page.input('stale'), undefined)
  page.button('Retry').props.onClick()
  page.text()
  await tick()
  assert.ok(page.input('new'))
  page.check('stored', false)
  page.button('Cancel').props.onClick()
  assert.equal(page.input('stored').props.checked, true)
  assert.deepEqual(page.writes, [])
})
