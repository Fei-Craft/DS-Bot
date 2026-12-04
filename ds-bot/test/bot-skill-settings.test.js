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
      return gate.promise.then(() => {
        if (payload.dshSkills === null) delete bot.dshSkills
        else bot.dshSkills = payload.dshSkills
      })
    },
    after: promise => promise,
  })
  let response
  let disabled = false
  const run = promise => promise.then(() => true, e => { errors.push(e.message); return false })
  const draw = () => render(React.createElement(BotSkillSettings, { key: bot.id, bot, actions, run, Card, disabled }))
  const button = label => walk(draw()).find(n => n.type === 'button' && text(n) === label)
  const input = name => walk(draw()).find(n => n.type === 'input' && n.props['aria-label'] === name)
  return {
    reads, writes, errors, bot, button, input, text: () => text(draw()),
    setDisabled: value => { disabled = value; draw() },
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
  assert.equal(page.button('Use DSH defaults').props['aria-pressed'], true)
})

test('the skill picker keeps malformed roster restrictions editable without restoring defaults', async t => {
  const page = editor(t, { dshSkills: { old: true } }, async () => [{ name: 'available' }])
  assert.equal(page.button('Only selected skills').props['aria-pressed'], true)
  await tick()
  assert.equal(page.input('available').props.checked, false)
  assert.match(page.text(), /0 selected/)
  page.bot.dshSkills = [null, 'unavailable', 123, 'bad.name', 'unavailable']
  assert.equal(page.input('unavailable').props.checked, true)
  assert.equal(page.input('bad.name'), undefined)
  assert.match(page.text(), /1 selected/)
  assert.equal(page.button('Save changes'), undefined)
  page.check('available', true)
  page.button('Save changes').props.onClick()
  await page.settle()
  assert.deepEqual(page.writes, [{ id: 'writer', dshSkills: ['unavailable', 'available'] }])
})

test('the skill picker retries malformed catalogs and offers only saveable names', async t => {
  const reads = [null, [null, { name: 9 }, { name: 'x_bad' }, { name: 'good-2', description: {} }]]
  const page = editor(t, { dshSkills: ['kept'] }, async () => reads.shift())
  page.text()
  await tick()
  assert.equal(page.input('kept').props.checked, true)
  page.button('Retry').props.onClick()
  page.text()
  await tick()
  assert.equal(page.input('x_bad'), undefined)
  assert.equal(page.input('good-2').props.checked, false)
  page.input('Search skills').props.onChange({ target: { value: 'missing' } })
  assert.match(page.text(), /No matches/)
  assert.deepEqual(page.writes, [])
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

test('transitioning to read-only clears any unsaved draft and restores saved roster state', async t => {
  const page = editor(t, { dshSkills: ['stored'] }, async () => [{ name: 'stored' }, { name: 'extra' }])
  page.text()
  await tick()
  assert.equal(page.input('stored').props.checked, true)
  assert.equal(page.input('extra').props.checked, false)
  page.check('extra', true)
  assert.equal(page.input('extra').props.checked, true)
  assert.ok(page.button('Cancel'))
  assert.ok(page.button('Save changes'))

  page.setDisabled(true)
  assert.equal(page.button('Cancel'), undefined)
  assert.equal(page.button('Save changes'), undefined)
  assert.equal(page.input('extra').props.checked, false)
  assert.equal(page.input('extra').props.disabled, true)
  assert.equal(page.input('stored').props.checked, true)

  // Leaving read-only keeps the draft cleared rather than resurrecting stale edits.
  page.setDisabled(false)
  assert.equal(page.button('Cancel'), undefined)
  assert.equal(page.button('Save changes'), undefined)
  assert.equal(page.input('extra').props.checked, false)
  assert.equal(page.input('extra').props.disabled, false)
  assert.deepEqual(page.writes, [])
})
